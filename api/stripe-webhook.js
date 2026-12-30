const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');

const ACTIVE = ['active', 'trialing'];

// Newer Stripe API versions keep the billing period on the subscription's items.
function period(sub, edge) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  return sub[`current_period_${edge}`] || (item && item[`current_period_${edge}`]) || null;
}

function paidThrough(sub) {
  if (['incomplete', 'incomplete_expired'].includes(sub.status)) return null; // never paid
  // If the first charge after a free trial fails, Stripe has already moved
  // the period forward a month. That month wasn't paid for, so don't
  // store it as paid-through time.
  const trialNeverPaid = sub.trial_end && period(sub, 'start') === sub.trial_end && !ACTIVE.includes(sub.status);
  return trialNeverPaid ? null : period(sub, 'end');
}

// This person's subscription that counts: an active one if there is any,
// otherwise the one paid up the longest.
async function bestSubscription(stripe, eventSub, userId, storedCustomer) {
  const found = new Map([[eventSub.id, eventSub]]);
  for (const customer of new Set([eventSub.customer, storedCustomer].filter(Boolean))) {
    try {
      const { data } = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 });
      for (const s of data) if (s.metadata && s.metadata.supabase_user_id === userId) found.set(s.id, s);
    } catch (err) {
      if (err.code !== 'resource_missing') throw err; // that customer was deleted in Stripe
    }
  }
  const rank = (s) => (ACTIVE.includes(s.status) ? 1 : 0);
  return [...found.values()].sort((a, b) =>
    rank(b) - rank(a) || (paidThrough(b) || 0) - (paidThrough(a) || 0) || (b.created || 0) - (a.created || 0))[0];
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method not allowed');
    return;
  }
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    res.status(500).send('Server is missing required environment variables.');
    return;
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    // Signature verification needs the exact raw request bytes — this only
    // works because bodyParser is disabled below (see module.exports.config).
    const rawBody = await buffer(req);
    event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    res.status(400).send(`Webhook Error: ${err.message}`);
    return;
  }

  const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  try {
    if (
      event.type === 'customer.subscription.created' ||
      event.type === 'customer.subscription.updated' ||
      event.type === 'customer.subscription.deleted'
    ) {
      const sub = event.data.object;
      const userId = sub.metadata && sub.metadata.supabase_user_id;

      if (userId) {
        // Events can arrive late, out of order, or for an older subscription, so
        // the plan is set from what Stripe has now, not from this one event.
        const { data: profile, error: readErr } = await admin
          .from('profiles').select('stripe_customer_id').eq('id', userId).maybeSingle();
        if (readErr) throw new Error(`Could not read profile: ${readErr.message}`);

        const current = await bestSubscription(stripe, sub, userId, profile && profile.stripe_customer_id);
        const isActive = ACTIVE.includes(current.status);
        const through = paidThrough(current);

        const { data: updated, error: writeErr } = await admin.from('profiles').update({
          plan: isActive ? 'pro' : 'free',
          stripe_customer_id: current.customer,
          stripe_subscription_id: current.id,
          plan_renews_at: through ? new Date(through * 1000).toISOString() : null
        }).eq('id', userId).select('id');
        // Throwing answers 500, and Stripe then sends the event again later.
        if (writeErr) throw new Error(`Could not update plan: ${writeErr.message}`);
        if (!updated.length && isActive) throw new Error(`Active subscription ${current.id} has no profile`);
      } else {
        console.warn(`Subscription event ${event.id} had no supabase_user_id in metadata`);
      }
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error('Webhook handler error:', err);
    res.status(500).send('Webhook handler error');
  }
};

// Disable Vercel's automatic JSON body parsing for this route — Stripe's
// signature check needs the untouched raw bytes, not a re-serialized copy.
module.exports.config = { api: { bodyParser: false } };

function buffer(readable) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    readable.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    readable.on('end', () => resolve(Buffer.concat(chunks)));
    readable.on('error', reject);
  });
}
