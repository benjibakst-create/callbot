// Serverless function (Vercel). Lets a signed-in user show or hide
// themselves on the community leaderboards. Written with the service role
// key because users can't edit leaderboard rows directly.

async function verifyUser(token) {
  if (!token) return null;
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

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !process.env.SUPABASE_ANON_KEY) {
    res.status(500).json({ error: 'Server is not configured for leaderboards.' });
    return;
  }

  const token = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  const user = await verifyUser(token);
  if (!user) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }

  const hidden = req.body && req.body.hidden === true;
  const headers = {
    'apikey': SUPABASE_SERVICE_ROLE_KEY,
    'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=minimal'
  };

  try {
    const [profileRes, entriesRes] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ hide_from_leaderboard: hidden })
      }),
      fetch(`${SUPABASE_URL}/rest/v1/leaderboard_entries?user_id=eq.${user.id}`, {
        method: 'PATCH', headers, body: JSON.stringify({ hidden })
      })
    ]);
    if (!profileRes.ok || !entriesRes.ok) {
      const detail = !profileRes.ok ? await profileRes.text() : await entriesRes.text();
      console.error('leaderboard-visibility failed:', detail.slice(0, 200));
      res.status(500).json({ error: "Couldn't update your leaderboard setting." });
      return;
    }
    res.status(200).json({ hidden });
  } catch (err) {
    console.error('leaderboard-visibility error:', err.message);
    res.status(500).json({ error: "Couldn't update your leaderboard setting." });
  }
};
