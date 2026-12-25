import { jest, test, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import express from 'express';
import request from 'supertest';
import Stripe from 'stripe';
import { configureMiddleware } from '../../server/bootstrap/middleware.js';
import { signJWT } from '../../server/lib/jwt.js';

// Real HTTP routes, signed JWTs, the Stripe SDK, and the production migration.
// Only the DB connection and Stripe's external HTTP service are replaced.
const pg = new PGlite();
jest.unstable_mockModule('../../server/db/drizzle.js', () => ({ db: drizzle(pg) }));
const config = { STRIPE_SECRET_KEY: 'sk_test_' + randomUUID().replaceAll('-', ''),
  STRIPE_WEBHOOK_SECRET: 'whsec_' + randomUUID().replaceAll('-', ''), STRIPE_PRICE_ID: 'price_fixture',
  STRIPE_RETURN_URL: 'https://driver.example.test/co-pilot' };
const driver = { user: randomUUID(), profile: randomUUID(), session: randomUUID() };
const neighbor = { user: randomUUID(), profile: randomUUID(), session: randomUUID() };
const noProfile = { user: randomUUID(), session: randomUUID() };
const customer = 'cus_local';
const subscription = 'sub_local';
const agentSecret = randomUUID();
const oldJwt = process.env.JWT_SECRET;
const oldAgent = process.env.VECTO_AGENT_SECRET;
let api, stripeServer, stripe, canonical, providerError, extraItems, calls, checkoutIntent;
const item = (id, price) => ({ id, object: 'subscription_item', price: { id: price } });
const subscriptionState = (status = 'active', price = config.STRIPE_PRICE_ID) => ({
  id: subscription, object: 'subscription', customer, livemode: false, status,
  items: { object: 'list', data: [item('si_first', price)], has_more: false },
});

async function gateway(env) {
  const app = express();
  await configureMiddleware(app, { billing: { env, createStripe: () => stripe } });
  app.post('/api/ordinary-json', (req, res) => res.json(req.body));
  return app;
}
function checkout(owner = driver, body = {}, id = checkoutIntent) {
  return request(api).post('/api/billing/checkout').set('User-Agent', 'Stripe route fixture')
    .set('Authorization', 'Bearer ' + owner.token).set('Idempotency-Key', id).send(body);
}
function entitlement(owner = driver) {
  return request(api).get('/api/billing/entitlement').set('User-Agent', 'Stripe route fixture')
    .set('Authorization', 'Bearer ' + owner.token);
}
function event(type = 'customer.subscription.updated', extra = {}) {
  return { id: 'evt_' + randomUUID(), object: 'event', type, created: 100, livemode: false,
    data: { object: { id: subscription, customer, status: 'canceled' } }, ...extra };
}
function deliver(payload, { sign = payload, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const signature = Stripe.webhooks.generateTestHeaderString({ payload: sign, secret: config.STRIPE_WEBHOOK_SECRET, timestamp });
  return request(api).post('/api/billing/stripe/webhook').set('User-Agent', 'Stripe/1.0 (+https://stripe.com/docs/webhooks)')
    .set('Stripe-Signature', signature).set('Content-Type', 'application/json').send(payload);
}
beforeAll(async () => {
  process.env.JWT_SECRET = randomUUID();
  process.env.VECTO_AGENT_SECRET = agentSecret;
  await pg.exec(`CREATE TABLE users (user_id uuid PRIMARY KEY, session_id uuid, current_main_run_id uuid,
    current_snapshot_id uuid, session_start_at timestamptz DEFAULT now(), last_active_at timestamptz DEFAULT now(),
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE TABLE driver_profiles (id uuid PRIMARY KEY, user_id uuid UNIQUE REFERENCES users(user_id));`);
  const migration = await readFile(new URL('../../migrations/20261125_stripe_billing.sql', import.meta.url), 'utf8');
  await pg.exec(migration);
  await pg.exec(migration);
  for (const owner of [driver, neighbor, noProfile]) {
    await pg.query('INSERT INTO users (user_id,session_id) VALUES ($1,$2)', [owner.user, owner.session]);
    if (owner.profile) await pg.query('INSERT INTO driver_profiles VALUES ($1,$2)', [owner.profile, owner.user]);
    owner.token = await signJWT({ sub: owner.user, sid: owner.session });
  }
  const provider = express();
  provider.use(express.urlencoded({ extended: false }));
  provider.use((req, _res, next) => {
    calls.push({ path: req.path, body: req.body, query: req.query, idempotency: req.get('Idempotency-Key') });
    next();
  });
  provider.post('/v1/customers', (_req, res) => res.json({ id: customer, object: 'customer', livemode: false }));
  provider.post('/v1/checkout/sessions', (_req, res) => res.json({ id: 'cs_test_local', object: 'checkout.session',
    url: 'https://checkout.stripe.test/local', livemode: false }));
  provider.get('/v1/subscriptions/:id', (req, res) => {
    if (providerError) return res.status(providerError.status).json({ error: { type: 'api_error', code: providerError.code } });
    return res.json({ ...canonical, id: req.params.id });
  });
  provider.get('/v1/subscription_items', (_req, res) => res.json({ object: 'list', data: extraItems, has_more: false }));
  stripeServer = await new Promise(resolve => {
    const server = provider.listen(0, '127.0.0.1', () => resolve(server));
  });
  stripe = new Stripe(config.STRIPE_SECRET_KEY, { host: '127.0.0.1', port: stripeServer.address().port, protocol: 'http', maxNetworkRetries: 0 });
  api = await gateway(config);
}, 30000);
beforeEach(async () => {
  await pg.exec('TRUNCATE billing_webhook_receipts, billing_subscriptions, billing_customers');
  calls = [];
  canonical = subscriptionState();
  extraItems = [];
  providerError = null;
  checkoutIntent = randomUUID();
});
afterAll(async () => {
  if (stripeServer) await new Promise(resolve => stripeServer.close(resolve));
  await pg.close();
  if (oldJwt === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldJwt;
  if (oldAgent === undefined) delete process.env.VECTO_AGENT_SECRET; else process.env.VECTO_AGENT_SECRET = oldAgent;
});

test.each([{}, ...Object.keys(config).map(missing => ({ ...config, [missing]: '' })),
  { ...config, STRIPE_SECRET_KEY: 'sk_live_rejected' }, { ...config, STRIPE_RETURN_URL: 'http://example.test' }])(
  'unavailable billing configuration %# handles all three real routes and ordinary JSON still works', async env => {
    const app = await gateway(env);
    for (const [method, path] of [['post', 'stripe/webhook'], ['post', 'checkout'], ['get', 'entitlement']]) {
      await request(app)[method]('/api/billing/' + path).set('User-Agent', 'Stripe route fixture').expect(503, { error: 'billing_unavailable' });
    }
    await request(app).post('/api/ordinary-json').set('User-Agent', 'Stripe route fixture').send({ ok: true }).expect(200, { ok: true });
    expect(calls).toHaveLength(0);
  });

test('checkout requires a live human profile, uses the server price and persists the profile UUID through retries', async () => {
  await request(api).post('/api/billing/checkout').set('User-Agent', 'Stripe route fixture').expect(401);
  await request(api).post('/api/billing/checkout').set('User-Agent', 'Stripe route fixture').set('x-vecto-agent-secret', agentSecret).expect(403);
  await checkout(noProfile).expect(403);
  await checkout(driver, { price: 'price_other', driver_profile_id: neighbor.profile }).expect(400);
  await checkout(driver, {}, 'bad').expect(400);
  expect(calls).toHaveLength(0);
  await Promise.all([checkout().expect(200, { url: 'https://checkout.stripe.test/local' }), checkout().expect(200)]);
  const customers = calls.filter(call => call.path === '/v1/customers');
  expect(customers).toHaveLength(1);
  expect(customers[0].body['metadata[driver_profile_id]']).toBe(driver.profile);
  expect((await pg.query('SELECT * FROM billing_customers')).rows).toEqual([{ id: driver.profile, customer_id: customer }]);
  const sessions = calls.filter(call => call.path === '/v1/checkout/sessions');
  expect(sessions).toHaveLength(2);
  for (const session of sessions) {
    expect(session.body).toEqual({ customer, mode: 'subscription', client_reference_id: driver.profile,
      'line_items[0][price]': config.STRIPE_PRICE_ID, 'line_items[0][quantity]': '1', success_url: config.STRIPE_RETURN_URL, cancel_url: config.STRIPE_RETURN_URL });
    expect(session.idempotency).toBe('checkout:' + driver.profile + ':' + checkoutIntent);
  }
  await entitlement().expect(200, { mode: 'test', active: false });
  await entitlement(noProfile).expect(403);
});

test('webhook verifies exact bytes, timestamp and mode before reconciling; checkout completion alone grants nothing', async () => {
  await checkout().expect(200);
  const payload = JSON.stringify(event(), null, 2);
  await deliver(payload, { sign: JSON.stringify(JSON.parse(payload)) }).expect(400, { error: 'invalid_signature' });
  await deliver(payload, { timestamp: Math.floor(Date.now() / 1000) - 600 }).expect(400);
  await deliver(JSON.stringify(event(undefined, { livemode: true }))).expect(400, { error: 'wrong_billing_mode' });
  await deliver(JSON.stringify(event('checkout.session.completed'))).expect(204);
  await deliver(JSON.stringify(event(undefined, { data: { object: { id: subscription, customer: 'cus_other' } } }))).expect(204);
  await entitlement().expect(200, { mode: 'test', active: false });
  expect(calls.filter(call => call.path.includes('/subscriptions/'))).toHaveLength(0);
  await deliver(payload).expect(204);
  await entitlement().expect('Cache-Control', 'no-store').expect(200, { mode: 'test', active: true });
  await entitlement(neighbor).expect(200, { mode: 'test', active: false });
});

test('concurrent duplicate and delayed events reconcile the current subscription and preserve other subscriptions', async () => {
  await checkout().expect(200);
  const changed = JSON.stringify(event());
  await Promise.all([deliver(changed).expect(204), deliver(changed).expect(204)]);
  expect(calls.filter(call => call.path.includes('/subscriptions/'))).toHaveLength(1);
  await entitlement().expect(200, { mode: 'test', active: true });
  canonical = subscriptionState('canceled');
  await deliver(JSON.stringify(event('customer.subscription.deleted', { created: 120 }))).expect(204);
  await deliver(JSON.stringify(event('customer.subscription.created', { created: 80 }))).expect(204);
  await entitlement().expect(200, { mode: 'test', active: false });
  canonical = subscriptionState('trialing', 'price_other');
  await deliver(JSON.stringify(event())).expect(204);
  await entitlement().expect(200, { mode: 'test', active: false });
  canonical.items.has_more = true;
  extraItems = [item('si_later', config.STRIPE_PRICE_ID)];
  await deliver(JSON.stringify(event(undefined, { data: { object: { id: 'sub_second', customer } } }))).expect(204);
  expect(calls.at(-1).query).toMatchObject({ subscription: 'sub_second', starting_after: 'si_first' });
  canonical = subscriptionState('unpaid');
  await deliver(JSON.stringify(event())).expect(204);
  await entitlement().expect(200, { mode: 'test', active: true });
});

test('provider outage and ownership mismatch roll back the receipt; retry succeeds and definitive deletion revokes', async () => {
  await checkout().expect(200);
  const message = JSON.stringify(event());
  providerError = { status: 503, code: 'temporarily_unavailable' };
  await deliver(message).expect(503, { error: 'billing_unavailable' });
  providerError = null;
  canonical.customer = 'cus_other';
  await deliver(message).expect(503);
  expect((await pg.query('SELECT event_id FROM billing_webhook_receipts')).rows).toHaveLength(0);
  canonical = subscriptionState();
  await deliver(message).expect(204);
  await entitlement().expect(200, { mode: 'test', active: true });
  providerError = { status: 404, code: 'resource_missing' };
  await deliver(JSON.stringify(event('customer.subscription.deleted'))).expect(204);
  await entitlement().expect(200, { mode: 'test', active: false });
});
