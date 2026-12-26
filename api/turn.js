const {
  loadPersona, sanitizeTone, clampPatience, cleanMessages, buildProspectSystemPrompt,
  BUILTIN_KEYS, freeProspectId
} = require('./_prompts');
const { loadBusiness } = require('./_business');

// ---- Voice lines from phones: transcribe inside the same request ----
// Phones record the caller's line and send it here as base64 audio, so the
// transcription and the prospect's reply happen in one round trip.
const AUDIO_TYPES = /^audio\/(webm|mp4|aac|ogg|mpeg|wav|x-m4a|m4a)$/i;
const MAX_AUDIO_BYTES = 3 * 1024 * 1024;

async function transcribeAudio(base64, audioType) {
  if (!process.env.DEEPGRAM_API_KEY) throw Object.assign(new Error('Voice input is not configured on the server.'), { status: 500 });
  const type = String(audioType || 'audio/webm').split(';')[0].trim();
  if (!AUDIO_TYPES.test(type)) throw Object.assign(new Error('Unsupported audio format.'), { status: 400 });
  const audio = Buffer.from(String(base64 || ''), 'base64');
  if (audio.length > MAX_AUDIO_BYTES) throw Object.assign(new Error('That line was too long — keep it under a minute.'), { status: 413 });
  if (audio.length < 500) return '';
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(
      'https://api.deepgram.com/v1/listen?model=nova-3&language=en&smart_format=true&punctuate=true',
      {
        method: 'POST',
        headers: { 'Authorization': `Token ${process.env.DEEPGRAM_API_KEY}`, 'Content-Type': type },
        body: audio,
        signal: controller.signal
      }
    );
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error('Deepgram STT error', response.status, errBody.slice(0, 300));
      throw Object.assign(new Error(`Speech-to-text failed (${response.status}).`), { status: 502 });
    }
    const data = await response.json();
    return ((data?.results?.channels?.[0]?.alternatives?.[0]?.transcript) || '').trim();
  } catch (err) {
    if (err.name === 'AbortError') throw Object.assign(new Error('Speech-to-text timed out.'), { status: 504 });
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Same labels the browser's summarizeTone() produces, computed here because
// the word count is only known once the line has been transcribed.
function toneFromStats(stats, text) {
  if (!stats || typeof stats !== 'object') return null;
  const avgVolume = Number(stats.avgVolume);
  const pitchRange = Number(stats.pitchRange);
  const pitchCount = Number(stats.pitchCount);
  const durationSec = Math.max(0.4, Number(stats.durationMs) / 1000 || 0);
  if (!Number.isFinite(avgVolume)) return null;
  const words = String(text || '').split(/\s+/).filter(Boolean).length;
  const wpm = words / (durationSec / 60);
  const volumeLabel = avgVolume < 0.02 ? 'quiet/soft-spoken' : avgVolume > 0.09 ? 'loud/emphatic' : 'normal volume';
  const pitchLabel = !(pitchCount > 3) ? null
    : pitchRange < 20 ? 'flat, monotone delivery'
    : pitchRange > 60 ? 'expressive, animated delivery'
    : 'moderately varied delivery';
  const paceLabel = wpm < 90 ? 'slow, halting pace' : wpm > 170 ? 'fast, rushed pace' : 'normal pace';
  return [volumeLabel, pitchLabel, paceLabel].filter(Boolean).join(', ');
}

// ---- Pro voice preview for free users ----
// Free users hear the Pro (Deepgram) voice on their first few calls, so they
// know what upgrading gets them. "Calls so far" = rows in their call_history.
const PRO_VOICE_PREVIEW_CALLS = 2;
async function countCompletedCalls(token, userId) {
  if (!token || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) return null;
  try {
    const response = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/call_history?select=id&user_id=eq.${userId}`,
      { headers: { 'Authorization': `Bearer ${token}`, 'apikey': process.env.SUPABASE_ANON_KEY, 'Prefer': 'count=exact', 'Range': '0-0' } }
    );
    if (!response.ok && response.status !== 206) return null;
    const range = response.headers.get('content-range') || '';
    const total = parseInt(range.split('/')[1], 10);
    return Number.isFinite(total) ? total : null;
  } catch (e) {
    return null; // on any doubt, no preview (keeps Deepgram costs bounded)
  }
}
function voiceTierFor(isPro, completedCalls) {
  if (isPro) return { tier: 'pro', remaining: null };
  if (completedCalls !== null && completedCalls < PRO_VOICE_PREVIEW_CALLS) {
    return { tier: 'preview', remaining: Math.max(0, PRO_VOICE_PREVIEW_CALLS - completedCalls - 1) };
  }
  return { tier: 'standard', remaining: 0 };
}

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

// Serverless function (runs on Vercel). One call per turn: Claude generates
// the prospect's full reply as structured JSON (via forced tool-calling, so
// the shape is guaranteed), then that text is sent to TTS, and the audio
// bytes come back as the response body with the metadata in headers.
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const user = await verifySupabaseUser(req);
  if (!user) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }
  
  const rlToken = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  const body = req.body || {};

  // Run the independent lookups at the same time instead of one after another.
  const proPromise = checkIsPro(rlToken, user.id);
  const countPromise = countCompletedCalls(rlToken, user.id);
  const businessPromise = loadBusiness(user.id, rlToken);
  const hasAudio = typeof body.audio === 'string' && body.audio.length > 0;
  const transcriptPromise = hasAudio
    ? transcribeAudio(body.audio, body.audioType).then(text => ({ text }), err => ({ err }))
    : null;
  const [withinLimit, persona] = await Promise.all([
    checkRateLimit(rlToken, user.id, 20, 60), // 20 turns/minute
    loadPersona(body.personaId, rlToken)
  ]);
  if (!withinLimit) {
    res.status(429).json({ error: "You're going a bit fast — try again in a moment." });
    return;
  }
  if (!persona) {
    res.status(400).json({ error: 'Unknown prospect.' });
    return;
  }

  // Pro gate enforced server-side: the built-in prospects are free, plus one
  // custom prospect of the user's own.
  const isBuiltin = BUILTIN_KEYS.includes(body.personaId);
  if (!isBuiltin && !(await proPromise).isPro && (await freeProspectId(user.id, rlToken)) !== body.personaId) {
    res.status(403).json({ error: 'Custom prospects require Pro.' });
    return;
  }

  let messages = cleanMessages(body.messages);
  let callerText = null;
  let toneDescriptor = sanitizeTone(body.toneDescriptor);
  if (hasAudio) {
    const t = await transcriptPromise;
    if (t.err) {
      res.status(t.err.status || 502).json({ error: t.err.message });
      return;
    }
    if (!t.text) {
      res.status(422).json({ error: 'no_speech' });
      return;
    }
    callerText = t.text.slice(0, 1000);
    if (body.interrupted === true) callerText += '…';
    if (messages) messages.push({ role: 'user', content: callerText });
    toneDescriptor = body.interrupted === true ? null : sanitizeTone(toneFromStats(body.toneStats, callerText));
  }
  // The call opens with the prospect saying "Hello?", so the history starts on
  // an assistant turn. Start it with a short user turn so the conversation
  // always alternates the way the Messages API expects.
  if (messages && messages[0].role === 'assistant') {
    messages = [{ role: 'user', content: '(The phone rings and you pick up.)' }, ...messages];
  }
  // Merge back-to-back lines from the same speaker (e.g. the caller talking
  // over the prospect twice) into one turn.
  if (messages) {
    messages = messages.reduce((acc, m) => {
      const last = acc[acc.length - 1];
      if (last && last.role === m.role) last.content = (last.content + ' ' + m.content).trim();
      else acc.push({ ...m });
      return acc;
    }, []);
  }
  if (!messages) {
    res.status(400).json({ error: 'Invalid conversation.' });
    return;
  }

  const business = (await proPromise).isPro ? await businessPromise : null;
  const system = buildProspectSystemPrompt({
    persona,
    business,
    patience: clampPatience(body.patience),
    toneDescriptor,
    interrupted: body.interrupted === true,
    scenario: body.scenario,
    context: body.scenarioContext,
    recall: body.recall
  });
  
  const voiceHint = persona.voiceHint;
  const rate = Number(body.speakingRate);
  const speakingRate = Number.isFinite(rate) ? Math.max(0.8, Math.min(1.4, rate)) : 1.02;

  const tool = {
    name: 'prospect_turn',
    description: "The prospect's next spoken line and how the call state changes as a result.",
    input_schema: {
      type: 'object',
      properties: {
        speech: { type: 'string', description: 'What the prospect says out loud, 1-3 short natural spoken sentences.' },
        patience_delta: { type: 'integer', description: 'How much the patience score changes this turn, from -25 to 15.' },
        hangup: { type: 'boolean', description: 'True if the prospect hangs up on this turn.' },
        won: { type: 'boolean', description: 'True only if a concrete next step is locked in on this turn (a specific day/time agreed, or a clear committed action). This ends the call, so speech must confirm the specifics and sign off. If the prospect is interested but details are not settled, set false and ask how to set it up.' }
      },
      required: ['speech', 'patience_delta', 'hangup', 'won']
    }
  };

  let result;
  const t0 = Date.now();
  try {
    result = await callClaudeTool({ system, messages, maxTokens: 200, tool });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
    return;
  }
  const claudeMs = Date.now() - t0;

  const [proCheck, completedCalls] = await Promise.all([proPromise, countPromise]);
  const voice = voiceTierFor(proCheck.isPro, completedCalls);

  let audioBuffer, format, provider;
  const t1 = Date.now();
  try {
    if (voice.tier !== 'standard' && process.env.DEEPGRAM_API_KEY) {
      try {
        audioBuffer = await speakWithDeepgram(result.speech, voiceHint, persona.deepgramVoice);
        format = 'mp3';
        provider = 'deepgram';
      } catch (deepgramErr) {
        console.error('Deepgram TTS failed, falling back to Google:', deepgramErr.message);
      }
    }
    if (!audioBuffer) {
      if (!process.env.GOOGLE_TTS_API_KEY) throw new Error('Server is missing GOOGLE_TTS_API_KEY.');
      audioBuffer = await speakWithGoogleServer(result.speech, voiceHint, speakingRate, persona.googleVoice);
      format = 'mp3';
      provider = 'google';
    }
  } catch (err) {
    // Don't fail the whole turn because the voice service is down or
    // misconfigured: send the reply text with no audio, and the browser
    // speaks it with its built-in voice instead.
    console.error('Server TTS failed, client will use browser voice:', err.message);
    audioBuffer = Buffer.alloc(0);
    format = 'none';
    provider = 'none';
    res.setHeader('X-TTS-Error', encodeURIComponent(String(err.message || 'TTS failed').slice(0, 200)));
  }
  const ttsMs = Date.now() - t1;

  res.setHeader('X-Speech', encodeURIComponent(result.speech));
  res.setHeader('X-Patience-Delta', String(result.patience_delta || 0));
  res.setHeader('X-Hangup', result.hangup ? 'true' : 'false');
  res.setHeader('X-Won', result.won ? 'true' : 'false');
  res.setHeader('X-Provider', provider);
  if (callerText !== null) res.setHeader('X-Caller-Text', encodeURIComponent(callerText));
  res.setHeader('X-Voice-Tier', provider === 'deepgram' ? voice.tier : 'standard');
  if (voice.remaining !== null) res.setHeader('X-Preview-Remaining', String(voice.remaining));
  res.setHeader('X-Format', format);
  res.setHeader('X-Timing-Claude-Ms', String(claudeMs));
  res.setHeader('X-Timing-TTS-Ms', String(ttsMs));
  res.setHeader('X-Timing-Total-Ms', String(Date.now() - t0));
  res.setHeader('Content-Type', format === 'wav' ? 'audio/wav' : format === 'none' ? 'application/octet-stream' : 'audio/mpeg');
  res.status(200).send(audioBuffer);
};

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
        // Haiku instead of Sonnet for this specific call — a 1-3 sentence
        // roleplay reply is a short, low-complexity generation, so this is
        // a reasonable place to trade a little nuance for speed. If replies
        // start feeling noticeably flatter or less sharp, swap this back to
        // 'claude-sonnet-5'.
        model: 'claude-haiku-4-5-20251001',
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
    if (toolBlock && toolBlock.input) return toolBlock.input;
    lastError = 'Model did not return a structured reply.';
  }
  throw { status: 502, message: lastError };
}

async function verifySupabaseUser(req) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) return null;
  try {
    const response = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': process.env.SUPABASE_ANON_KEY }
    });
    if (!response.ok) return null;
    return await response.json();
  } catch (e) {
    return null;
  }
}

async function checkIsPro(token, userId) {
  if (!token || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) return { isPro: false };
  try {
    const response = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/profiles?select=plan,plan_renews_at,free_access&id=eq.${userId}`,
      { headers: { 'Authorization': `Bearer ${token}`, 'apikey': process.env.SUPABASE_ANON_KEY } }
    );
    if (!response.ok) return { isPro: false };
    const rows = await response.json();
    const row = rows && rows[0];
    if (!row) return { isPro: false };
    if (row.free_access) return { isPro: true };
    if (row.plan === 'pro') return { isPro: true };
    if (row.plan_renews_at && new Date(row.plan_renews_at) > new Date()) return { isPro: true };
    return { isPro: false };
  } catch (e) {
    return { isPro: false };
  }
}

// MP3 here (not WAV) because full replies are several seconds long and WAV
// is ~8x bigger, which made replies slow to arrive on phones. The browser
// plays these from a Blob URL, so the data-URI clipping issue doesn't apply.
async function speakWithDeepgram(text, voiceHint, voiceModel) {
  const model = voiceModel || (voiceHint === 'male' ? 'aura-2-arcas-en' : 'aura-2-asteria-en');
  let lastErr;
  // Two attempts total: if the first one times out (Deepgram hanging, not
  // erroring), retry once before letting this bubble up and fall back to
  // Google. A hard error (bad response, non-timeout) is NOT retried here —
  // it goes straight to the existing fallback, since retrying a real error
  // is unlikely to help and just adds latency.
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(
        `https://api.deepgram.com/v1/speak?model=${model}&encoding=mp3&bit_rate=48000`,
        {
          method: 'POST',
          headers: { 'Authorization': `Token ${process.env.DEEPGRAM_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: controller.signal
        }
      );
      clearTimeout(timeoutId);
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`Deepgram API ${response.status}: ${errBody.slice(0, 200)}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      clearTimeout(timeoutId);
      if (err.name === 'AbortError') {
        lastErr = new Error('Deepgram request timed out after 4s');
        continue; // retry once on timeout specifically
      }
      throw err; // hard error — no retry, fall back to Google immediately
    }
  }
  throw lastErr; // both attempts timed out
}

async function speakWithGoogleServer(text, voiceHint, speakingRate, googleVoice) {
  const voiceName = googleVoice || (voiceHint === 'male' ? 'en-US-Wavenet-D' : 'en-US-Wavenet-F');
  const response = await fetch(
    `https://texttospeech.googleapis.com/v1/text:synthesize?key=${process.env.GOOGLE_TTS_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: 'en-US', name: voiceName },
        audioConfig: { audioEncoding: 'MP3', speakingRate: typeof speakingRate === 'number' ? speakingRate : 1.02 }
      })
    }
  );
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error?.message || 'Google TTS error');
  }
  const data = await response.json();
  if (!data.audioContent) throw new Error('Google TTS returned no audio');
  return Buffer.from(data.audioContent, 'base64');
}
