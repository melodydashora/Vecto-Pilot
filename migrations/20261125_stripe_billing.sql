-- Billing is bound to the permanent human profile. Customer and subscription IDs
-- belong to one Stripe mode. No entitlement changes existing product access.
CREATE TABLE IF NOT EXISTS billing_customers (
  id uuid PRIMARY KEY REFERENCES driver_profiles(id) ON DELETE CASCADE,
  customer_id text NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS billing_subscriptions (
  subscription_id text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES billing_customers(customer_id) ON DELETE CASCADE,
  price_id text NOT NULL,
  active boolean NOT NULL
);
CREATE INDEX IF NOT EXISTS billing_subscriptions_customer_idx ON billing_subscriptions(customer_id);
CREATE TABLE IF NOT EXISTS billing_webhook_receipts (
  event_id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
