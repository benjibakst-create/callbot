const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');

const TRIAL_DAYS = 7; // keep in sync with TRIAL_DAYS in public/app.html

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

  const required = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_PRICE_MONTHLY', 'STRIPE_PRICE_YEARLY'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length) {
    res.status(500).json({ error: `Server is missing: ${missing.join(', ')}` });
    return;
  }

  const anon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
  const { data: userData, error: userErr } = await anon.auth.getUser(token);
  if (userErr || !userData?.user) {
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }
  const user = userData.user;

  const { interval, check, trial } = req.body || {};
  const priceId = interval === 'year' ? process.env.STRIPE_PRICE_YEARLY : process.env.STRIPE_PRICE_MONTHLY;

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  // service_role bypasses RLS/column grants — needed to read/write the
  // stripe_customer_id column, which is locked down from anon/authenticated.
  const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  try {
    const { data: profile } = await admin
      .from('profiles')
      .select('stripe_customer_id')
      .eq('id', user.id)
      .maybeSingle();

    let customerId = profile && profile.stripe_customer_id;

    // The free trial is for people who have never had a subscription.
    let past = [];
    if (customerId) {
      past = (await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })).data;
    }
    const trialEligible = past.length === 0;
    if (check) {
      res.status(200).json({ trialEligible });
      return;
    }
    if (past.some((s) => ['active', 'trialing'].includes(s.status))) {
      res.status(409).json({ error: 'You already have Pro. Refresh the page to see it.' });
      return;
    }
    // Never send someone who was shown "free trial" to a checkout that charges today.
    if (trial === true && !trialEligible) {
      res.status(409).json({ error: "You've already used your free trial. Refresh to see the regular price.", trialEligible: false });
      return;
    }
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: { supabase_user_id: user.id }
      });
      customerId = customer.id;
      await admin.from('profiles').update({ stripe_customer_id: customerId }).eq('id', user.id);
    }

    const origin = req.headers.origin || `https://${req.headers.host}`;

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      // Metadata on the subscription (not just the checkout session) so
      // every subscription lifecycle webhook event carries the mapping
      // back to this Supabase user, including renewals and cancellations.
      subscription_data: {
        metadata: { supabase_user_id: user.id },
        ...(trialEligible ? { trial_period_days: TRIAL_DAYS } : {})
      },
      success_url: `${origin}/app.html?checkout=success`,
      cancel_url: `${origin}/app.html?checkout=cancel`
    });

    res.status(200).json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
