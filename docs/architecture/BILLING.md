# Stripe sandbox billing

The gateway supports hosted subscription Checkout for one server-configured recurring price. Billing attaches to the permanent `driver_profiles.id`. An authenticated driver can read the sandbox subscription state. Product access has no dependency on the billing tables.

## Configuration

Set `STRIPE_SECRET_KEY` to a sandbox secret key, `STRIPE_WEBHOOK_SECRET` to the signing secret for this endpoint in the same sandbox, `STRIPE_PRICE_ID` to the operator's recurring test price, and `STRIPE_RETURN_URL` to the full application return URL. The return URL requires HTTPS except on loopback. Missing or incomplete configuration and live keys leave all three billing routes disabled with HTTP 503. The example environment file supplies empty values.

Register `POST /api/billing/stripe/webhook` for Stripe snapshot events for `customer.subscription.created`, `.updated`, `.deleted`, `.paused`, and `.resumed`. Apply the versioned billing migration through the existing migration runner. The gateway mounts the raw JSON webhook before its general JSON parser and verifies the Stripe signature against those exact bytes. [Stripe webhook setup](https://docs.stripe.com/webhooks)

## Driver and webhook flow

1. Send a driver bearer token and a UUID in the `Idempotency-Key` header to `POST /api/billing/checkout`. Send an empty request body and reuse that UUID for retries of the same checkout action. The gateway looks up the permanent profile from the authenticated user, creates or reuses its sandbox customer, and asks Stripe for a hosted Checkout URL using the configured price and return destination. Service accounts and sessions without profiles cannot create checkout sessions. [Stripe Checkout Sessions](https://docs.stripe.com/api/checkout/sessions/create)
2. The browser return and checkout completion do not grant an entitlement. For signed subscription lifecycle events, the server locks the registered customer, checks the event ID, and retrieves Stripe's current subscription. This allows old events and events with equal timestamps to arrive in either order. The configured price must be present on an active or trialing subscription. A canceled, unpaid or missing subscription contributes no entitlement. Other subscriptions are evaluated independently. [Stripe subscription events](https://docs.stripe.com/billing/subscriptions/webhooks)
3. The event receipt and entitlement commit in the same transaction. Temporary provider or database failures return HTTP 503 and allow redelivery. Wrong-mode events and invalid signatures receive HTTP 400. Repeated completed events and unrelated event types receive HTTP 204.
4. `GET /api/billing/entitlement` requires the same driver authentication and returns `{"mode":"test","active":true|false}` for that driver's configured price. An account with no matching subscription returns `active: false`. Offer Analyzer ride eligibility and driver preferences are independent.

## Verification

`tests/billing/stripe.test.js` exercises the gateway middleware, real driver JWTs, the Stripe SDK request encoder and signature verifier, billing migration, and SQL transactions in disposable PGlite. Stripe API responses come from a loopback fixture. The suite covers disabled configuration, driver/profile mapping, checkout retries, price selection, partial provider failure, duplicate and unordered deliveries, price changes, pagination, and revocation. These checks run inside `npm run verify`. Hosted checkout completion and event delivery from a configured Stripe account require a separate sandbox check.
