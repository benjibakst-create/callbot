// Serverless function (runs on Vercel). Turns a short recording of the caller
// into text with Deepgram. Used on phones (and browsers without built-in
// speech recognition) instead of the Web Speech API, which on phones asks
// for the mic twice, plays a system "ding", and can stop listening after the
// first line.
//
// The browser sends the raw audio bytes as application/octet-stream, with
// the recording's real type in the X-Audio-Type header.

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
    return true; // fail open, same as the other endpoints
  }
}

async function verifySupabaseUser(token) {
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

async function readBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'binary');
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

const ALLOWED_TYPES = /^audio\/(webm|mp4|aac|ogg|mpeg|wav|x-m4a|m4a)/i;
const MAX_BYTES = 4 * 1024 * 1024; // ~4 MB, well over a minute of speech

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const token = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  const user = await verifySupabaseUser(token);
  if (!user) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }

  const withinLimit = await checkRateLimit(token, user.id, 20, 60); // 20 lines/minute
  if (!withinLimit) {
    res.status(429).json({ error: "You're going a bit fast — try again in a moment." });
    return;
  }

  if (!process.env.DEEPGRAM_API_KEY) {
    res.status(500).json({ error: 'Voice input is not configured on the server.' });
    return;
  }

  const audioType = String(req.headers['x-audio-type'] || 'audio/webm').split(';')[0].trim();
  if (!ALLOWED_TYPES.test(audioType)) {
    res.status(400).json({ error: 'Unsupported audio format.' });
    return;
  }

  let audio;
  try {
    audio = await readBody(req);
  } catch (e) {
    res.status(400).json({ error: 'Could not read the recording.' });
    return;
  }
  if (!audio || audio.length < 500) {
    res.status(200).json({ text: '' });
    return;
  }
  if (audio.length > MAX_BYTES) {
    res.status(413).json({ error: 'That recording was too long — keep lines under a minute.' });
    return;
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    const response = await fetch(
      'https://api.deepgram.com/v1/listen?model=nova-3&language=en&smart_format=true&punctuate=true',
      {
        method: 'POST',
        headers: { 'Authorization': `Token ${process.env.DEEPGRAM_API_KEY}`, 'Content-Type': audioType },
        body: audio,
        signal: controller.signal
      }
    );
    clearTimeout(timeoutId);
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error('Deepgram STT error', response.status, errBody.slice(0, 300));
      res.status(502).json({ error: `Speech-to-text failed (${response.status}).` });
      return;
    }
    const data = await response.json();
    const alt = data?.results?.channels?.[0]?.alternatives?.[0] || {};
    res.status(200).json({ text: (alt.transcript || '').trim() });
  } catch (err) {
    console.error('Transcribe error:', err.message);
    res.status(502).json({ error: err.name === 'AbortError' ? 'Speech-to-text timed out.' : 'Speech-to-text failed.' });
  }
};
