// Checks and atomically increments a per-user request count in a sliding
// window, via a Postgres function (so concurrent requests can't race past
// the limit). Fails OPEN on error — a rate-limiter outage should never be
// the thing that breaks the app for legitimate users.
async function checkRateLimit(token, userId, limit, windowSeconds) {
  try {
    const response = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/check_and_increment_rate_limit`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'apikey': process.env.SUPABASE_ANON_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_user_id: userId, p_limit: limit, p_window_seconds: windowSeconds })
    });
    if (!response.ok) return true;
    return (await response.json()) === true;
  } catch (e) {
    return true;
  }
}

// Serverless function (runs on Vercel). Verifies the caller is a real
// logged-in Supabase user before spending your Anthropic API budget.
const { createClient } = require('@supabase/supabase-js');
const { loadPersona, buildFeedbackSystemPrompt } = require('./_prompts');
const { loadBusiness, isProUser } = require('./_business');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    res.status(500).json({ error: 'Server is missing SUPABASE_URL / SUPABASE_ANON_KEY.' });
    return;
  }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
  const { data: userData, error: userErr } = await supabase.auth.getUser(token);
  if (userErr || !userData?.user) {
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }

    const withinLimit = await checkRateLimit(token, userData.user.id, 10, 60); // 10 debriefs/minute
  if (!withinLimit) {
    res.status(429).json({ error: "You're going a bit fast — try again in a moment." });
    return;
  }

   const body = req.body || {};

  const persona = await loadPersona(body.personaId, token);
  if (!persona) {
    res.status(400).json({ error: 'Unknown prospect.' });
    return;
  }

  const outcome = ['win', 'hangup', 'end'].includes(body.outcome) ? body.outcome : 'end';
  const transcript = typeof body.transcript === 'string' ? fitTranscript(body.transcript) : '';
  if (!transcript) {
    res.status(400).json({ error: 'Missing transcript.' });
    return;
  }
   
  const [pro, business] = await Promise.all([
    isProUser(token, userData.user.id), loadBusiness(userData.user.id, token)
  ]);
  const system = buildFeedbackSystemPrompt({
    persona, outcome, business: pro ? business : null,
    scenario: body.scenario,
    context: body.scenarioContext,
    recall: body.recall
  });

  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({ error: 'Server is missing ANTHROPIC_API_KEY. Set it in your Vercel project settings.' });
    return;
  }

  const tool = {
    name: 'call_feedback',
    description: 'Structured coaching feedback scoring the cold call that just happened.',
    input_schema: {
      type: 'object',
      properties: {
        overall_score: { type: 'integer', description: '0-100 overall score.' },
        opener_score: { type: 'integer', description: '0-100 score for the opening of the call.' },
        objection_handling_score: { type: 'integer', description: '0-100 score for handling objections.' },
        closing_score: { type: 'integer', description: '0-100 score for the close / next-step ask.' },
        strengths: {
          type: 'array',
          items: { type: 'string' },
          description: '2-3 concrete, specific things the caller did well, one sentence each.'
        },
        improvements: {
          type: 'array',
          items: { type: 'string' },
          description: '2-3 concrete, specific things to improve, one sentence each.'
        },
        key_moment: {
          type: 'string',
          description: 'A short paraphrase of the single most important moment in the call and why it mattered.'
        }
      },
      required: ['overall_score', 'opener_score', 'objection_handling_score', 'closing_score', 'strengths', 'improvements', 'key_moment']
    }
  };

  try {
    const parsed = await callClaudeTool({
      system,
      messages: [{ role: 'user', content: `Transcript:\n${transcript}` }],
      maxTokens: 1200,
      tool
    });
    // Community leaderboard: written here, on the server, with the service
    // role key, so nobody can post a score they didn't get from the coach.
    // Prospects made from someone's business info are private, so they have none.
    parsed.leaderboard = persona.isPrivate ? null : await recordLeaderboardEntry({
      userId: userData.user.id,
      personaKey: String(body.personaId || ''),
      personaName: persona.name,
      scenario: typeof body.scenario === 'string' ? body.scenario.slice(0, 40) : null,
      outcome,
      fb: parsed,
      callerLines: (transcript.match(/^CALLER:/gm) || []).length
    });
    res.status(200).json(parsed);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
};

// Room for well over an hour of talking. Past that, the middle goes: the opening
// and the close matter most to the score.
const MAX_TRANSCRIPT = 60000;
function fitTranscript(text) {
  if (text.length <= MAX_TRANSCRIPT) return text;
  return `${text.slice(0, 20000)}\n[The middle of this very long call is left out here.]\n${text.slice(-(MAX_TRANSCRIPT - 20000))}`;
}

const LEADERBOARD_MIN_CALLER_LINES = 3;
const clampScore = n => Math.max(0, Math.min(100, parseInt(n, 10) || 0));

// Keeps each user's best score per prospect. Returns where that best ranks.
// Never throws: a leaderboard problem must not break the debrief.
async function recordLeaderboardEntry({ userId, personaKey, personaName, scenario, outcome, fb, callerLines }) {
  try {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !personaKey) return null;
    if (callerLines < LEADERBOARD_MIN_CALLER_LINES) {
      return { eligible: false, minLines: LEADERBOARD_MIN_CALLER_LINES };
    }
    const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const score = clampScore(fb.overall_score);

    const [{ data: profile }, { data: existing, error: readErr }] = await Promise.all([
      admin.from('profiles').select('*').eq('id', userId).maybeSingle(),
      admin.from('leaderboard_entries').select('overall_score').eq('user_id', userId).eq('persona_key', personaKey).maybeSingle()
    ]);
    if (readErr) { console.error('Leaderboard read failed:', readErr.message); return null; }

    const newBest = !existing || score > existing.overall_score;
    if (newBest) {
      const { error: writeErr } = await admin.from('leaderboard_entries').upsert({
        user_id: userId,
        username: profile?.username || 'caller',
        hidden: profile?.hide_from_leaderboard === true,
        persona_key: personaKey,
        persona_name: String(personaName || '').slice(0, 80),
        scenario,
        outcome,
        overall_score: score,
        opener_score: clampScore(fb.opener_score),
        objection_handling_score: clampScore(fb.objection_handling_score),
        closing_score: clampScore(fb.closing_score),
        strengths: (Array.isArray(fb.strengths) ? fb.strengths : []).slice(0, 3).map(x => String(x).slice(0, 300)),
        key_moment: String(fb.key_moment || '').slice(0, 500),
        created_at: new Date().toISOString()
      }, { onConflict: 'user_id,persona_key' });
      if (writeErr) { console.error('Leaderboard write failed:', writeErr.message); return null; }
    }

    const best = newBest ? score : existing.overall_score;
    // Rank among the entries other people can see, plus your own.
    const meHidden = profile?.hide_from_leaderboard === true;
    const [{ count: higher }, { count: visible }] = await Promise.all([
      admin.from('leaderboard_entries').select('id', { count: 'exact', head: true })
        .eq('persona_key', personaKey).eq('hidden', false).neq('user_id', userId).gt('overall_score', best),
      admin.from('leaderboard_entries').select('id', { count: 'exact', head: true })
        .eq('persona_key', personaKey).eq('hidden', false)
    ]);
    const total = (visible || 0) + (meHidden ? 1 : 0);
    return { eligible: true, newBest, best, rank: (higher || 0) + 1, total: Math.max(total, 1), hidden: meHidden };
  } catch (e) {
    console.error('Leaderboard error:', e.message);
    return null;
  }
}

async function callClaudeTool({ system, messages, maxTokens, tool }) {
  let lastError = 'no response';

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: maxTokens,
        system,
        messages,
        tools: [tool],
        tool_choice: { type: 'tool', name: tool.name }
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw { status: response.status, message: data.error?.message || 'Anthropic API error' };
    }

    const toolBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === tool.name);
    if (toolBlock && toolBlock.input) {
      return toolBlock.input;
    }
    lastError = 'Model did not return a structured reply.';
  }

  throw { status: 502, message: lastError };
}
