import express from 'express';
import Stripe from 'stripe';
import { eq, and } from 'drizzle-orm';
import { driver_profiles, billing_customers, billing_subscriptions, billing_webhook_receipts } from '../../../shared/schema.js';

// Only sandbox subscriptions can be created by this integration. The return
// destination and recurring price are chosen by the server operator.
function configuration(env) {
  const { STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: secret, STRIPE_PRICE_ID: price, STRIPE_RETURN_URL: destination } = env;
  if (!/^sk_test_\w+$/.test(key || '') || !/^whsec_\w+$/.test(secret || '') || !/^price_\w+$/.test(price || '')) return null;
  try {
    const url = new URL(destination);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return null;
    if (url.username || url.password) return null;
  } catch { return null; }
  return { key, secret, price, destination };
}

const subscriptionEvents = new Set(['customer.subscription.created', 'customer.subscription.updated',
  'customer.subscription.deleted', 'customer.subscription.paused', 'customer.subscription.resumed']);

async function currentEntitlement(stripe, customerId, subscriptionId, price) {
  let current;
  try {
    current = await stripe.subscriptions.retrieve(subscriptionId);
  } catch (error) {
    // A deleted subscription may already be unavailable at delivery time.
    // Only a definitive absence from Stripe is grounds to revoke on a failed read.
    if (error.statusCode === 404 && error.code === 'resource_missing') return false;
    throw error;
  }
  if (current.id !== subscriptionId || current.customer !== customerId || current.livemode !== false) {
    throw new Error('Subscription identity mismatch');
  }
  if (!['active', 'trialing'].includes(current.status)) return false;
  if (current.items.data.some(item => item.price.id === price)) return true;
  if (current.items.has_more) {
    for await (const item of stripe.subscriptionItems.list({ subscription: current.id, limit: 100, starting_after: current.items.data.at(-1).id })) {
      if (item.price.id === price) return true;
    }
  }
  return false;
}

export function mountStripeBilling(app, { env = process.env, createStripe = key => new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 }) } = {}) {
  const config = configuration(env);
  const stripe = config && createStripe(config.key);
  const unavailable = res => res.status(503).json({ error: 'billing_unavailable' });
  const getDatabase = async () => (await import('../../db/drizzle.js')).db;
  app.use('/api/billing', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Mounted by configureMiddleware before the general JSON parser. Only the
  // exact original bytes, verified by Stripe, may start a reconciliation.
  app.post('/api/billing/stripe/webhook', express.raw({ type: 'application/json', inflate: false, limit: '1mb' }), async (req, res) => {
    if (!config) return unavailable(res);
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), config.secret);
    } catch { return res.status(400).json({ error: 'invalid_signature' }); }
    if (event.livemode !== false) return res.status(400).json({ error: 'wrong_billing_mode' });
    if (!subscriptionEvents.has(event.type)) return res.sendStatus(204);
    try {
      const db = await getDatabase();
      const sub = event.data.object;
      await db.transaction(async tx => {
        const [customer] = await tx.select().from(billing_customers).where(eq(billing_customers.customer_id, sub.customer)).for('update');
        if (!customer) return; // Another product using the same Stripe sandbox.
        const receipt = await tx.insert(billing_webhook_receipts).values({ event_id: event.id }).onConflictDoNothing().returning();
        if (!receipt.length) return;
        // Stripe does not guarantee delivery order and timestamps can tie. Read
        // its current subscription while holding the customer's row lock. A
        // transient API failure rolls back the receipt, allowing Stripe to retry.
        const eligible = await currentEntitlement(stripe, customer.customer_id, sub.id, config.price);
        await tx.insert(billing_subscriptions).values({ subscription_id: sub.id, customer_id: customer.customer_id, price_id: config.price, active: eligible })
          .onConflictDoUpdate({ target: billing_subscriptions.subscription_id, set: { active: eligible, price_id: config.price }, setWhere: eq(billing_subscriptions.customer_id, customer.customer_id) });
      });
      return res.sendStatus(204);
    } catch { return unavailable(res); }
  });

  // Register JSON parsing only for checkout. All other API paths use
  // the gateway's ordinary parser. Disabled billing never opens a DB connection.
  const human = async (req, res, next) => {
    if (!config) return unavailable(res);
    try {
      const { requireAuth } = await import('../../middleware/auth.js');
      return await requireAuth(req, res, () => {
        if (req.auth?.isAgent || !req.auth?.userId || !req.auth.sessionId) return res.status(403).json({ error: 'driver_required' });
        return next();
      });
    } catch { return unavailable(res); }
  };
  app.post('/api/billing/checkout', human, express.json({ limit: '4kb' }), async (req, res) => {
    if (Object.keys(req.body || {}).length) return res.status(400).json({ error: 'checkout_parameters_not_supported' });
    const intent = req.get('Idempotency-Key');
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(intent || '')) return res.status(400).json({ error: 'checkout_request_id_required' });
    try {
      const db = await getDatabase();
      const account = await db.transaction(async tx => {
        const [profile] = await tx.select({ id: driver_profiles.id }).from(driver_profiles).where(eq(driver_profiles.user_id, req.auth.userId)).for('update');
        if (!profile) return null;
        const [existing] = await tx.select().from(billing_customers).where(eq(billing_customers.id, profile.id));
        if (existing) return existing;
        const customer = await stripe.customers.create({ metadata: { driver_profile_id: profile.id } }, { idempotencyKey: `driver:${profile.id}` });
        if (customer.livemode !== false) throw new Error('Wrong customer mode');
        const [created] = await tx.insert(billing_customers).values({ id: profile.id, customer_id: customer.id }).returning();
        return created;
      });
      if (!account) return res.status(403).json({ error: 'driver_required' });
      const session = await stripe.checkout.sessions.create({ mode: 'subscription', customer: account.customer_id,
        client_reference_id: account.id, line_items: [{ price: config.price, quantity: 1 }],
        success_url: config.destination, cancel_url: config.destination }, { idempotencyKey: `checkout:${account.id}:${intent}` });
      if (!session.url || session.livemode !== false) throw new Error('Invalid checkout response');
      return res.json({ url: session.url });
    } catch { return unavailable(res); }
  });
  app.get('/api/billing/entitlement', human, async (req, res) => {
    try {
      const db = await getDatabase();
      const [profile] = await db.select({ id: driver_profiles.id }).from(driver_profiles).where(eq(driver_profiles.user_id, req.auth.userId));
      if (!profile) return res.status(403).json({ error: 'driver_required' });
      const [entitled] = await db.select({ active: billing_subscriptions.active }).from(billing_customers)
        .innerJoin(billing_subscriptions, eq(billing_customers.customer_id, billing_subscriptions.customer_id))
        .where(and(eq(billing_customers.id, profile.id), eq(billing_subscriptions.price_id, config.price), eq(billing_subscriptions.active, true))).limit(1);
      return res.json({ mode: 'test', active: Boolean(entitled) });
    } catch { return unavailable(res); }
  });
}
