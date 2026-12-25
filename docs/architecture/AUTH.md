# Authentication and session ownership

Session policy updated December 25, 2026. Verification uses mocked routes,
isolated PostgreSQL/PGlite databases and browser API fixtures. Those checks
do not establish production deployment.

## Entry points and credential flow

[auth.js](../../server/api/auth/auth.js) is mounted at `/api/auth` by
[bootstrap/routes.js](../../server/bootstrap/routes.js).

| Entry | Current behavior |
|---|---|
| `POST /register` | Validates submitted identity/password/phone/terms/profile, resolves address when available, transactionally creates account/profile/vehicle/credentials with no active session. The web client asks the driver to sign in afterward. The compatibility token is bound to an unused UUID and cannot authenticate; `sessionId` is null. Address-provider uncertainty is not confirmation; see [independent pipelines](INDEPENDENT_PIPELINES.md). |
| `POST /login` | Compares the password with bcrypt outside the transaction and rechecks the hash and lockout state under the credential row lock. Five failed attempts impose a 15-minute lock. Successful sign-in replaces any previous session under the owner lock without a second confirmation. Credential updates, session changes and local token signing complete in one transaction. |
| `POST /login/recovery` | Uses the saved proof to recover only the original live session. Optional `endIfMissing: true` ends an unclaimed attempt. Recovery never creates a session or advances its clocks. |
| `POST /login/recovery/cancel` | Records cancellation even if the original request has not arrived. A completed attempt can clear only its own current session; a delayed login cannot commit after cancellation. |
| `GET /google`, `POST /google/exchange` | Google authorization-code flow with one-time expiring state and verified Google identity. A successful exchange replaces any previous session in the same transaction as account changes. New OAuth profiles can be incomplete. The response uses the same public profile and vehicle fields as password login. |
| `GET /me` | Requires authentication. Reads the owner profile and active primary vehicle under the shared owner row lock so one response cannot mix settings revisions. |
| `PUT /profile` | Requires the saved settings revision and a live driver session; see [preferences and admission](USER_PREFERENCES.md). |
| `POST /forgot-password`, `POST /reset-password` | Email token or SMS code reset. Reset claims are consumed atomically with credential changes and session invalidation; replay cannot succeed twice. |
| `POST /logout` | Clears session/current snapshot/current MAIN pointer only for the session authenticated by this request. A delayed logout cannot erase a newer login. Account rows are preserved. |
| `GET /apple` | Stub redirect, not an implemented Apple flow. |
| `POST /token` | Development helper; disabled in production. It does not establish a verified driver session. |

Uber OAuth was removed at Melody's request on September 13 because the app has no
Uber API relationship. It must not be inferred from supported driving services.
Password hashing/strength is owned by [password.js](../../server/lib/auth/password.js);
OAuth/email/SMS helpers live under `server/lib/auth/`. Model/provider pins do not
belong in this authentication document.

## Tokens and live sessions

[jwt.js](../../server/lib/jwt.js) signs/verifies HS256 JWTs with issuer
`vecto-pilot`, audience `vecto-pilot-api`, subject, issued time and two-hour expiry.
Current login tokens also carry `sid`, the newly created session identity.
Configured secrets are read by name; never paste them into docs or test receipts.
The development fallback is the existing workspace-specific environment value.

[middleware/auth.js](../../server/middleware/auth.js) dispatches three-segment
JWTs and the still-present two-segment legacy HMAC path separately. Failed JWT
verification does not downgrade to HMAC. Legacy/unbound tokens lack `sid`; they
still require a live database session but do not acquire modern token binding by
assertion. Their retirement remains separate work, not a completed cleanup.

`requireAuth` first accepts configured agent/bridge credentials, otherwise
verifies Bearer credentials, reads `users`, checks the token's session binding,
and applies [session-policy.js](../../server/lib/auth/session-policy.js):

- A real nonempty session and finite, nonfuture start/activity timestamps are
  required; activity cannot precede session start.
- The sliding inactivity window is one hour; the absolute session limit is two
  hours. These are checked against the stored timestamps, not inferred from UI.
- Expiry clears only the captured session/timestamps. If a concurrent renewal
  wins, middleware rereads and revalidates rather than clearing a newer state.
- Authenticated request activity uses SQL `GREATEST`, scoped to the same session;
  an older delayed request cannot move the activity clock backward.
- Session-store failure returns 503; missing/invalid/expired credentials or
  session return 401. Invalid timestamp state does not authenticate.

Melody's December 25 request supersedes the October 9 confirmation step.
Each successful new password or Google sign-in immediately replaces the previous
session. The driver signs in once, even when another device is still signed in.

[createDriverSession](../../server/lib/auth/driver-session.js) locks the account's
`users` row. Concurrent sign-ins take turns under this lock. The last one to
commit owns the only current session. Each sign-in assigns a new session ID,
resets both session clocks and clears `current_snapshot_id` and
`current_main_run_id`. Account data, saved offers and historical snapshots
survive. The transaction also reads the profile and vehicle and signs the
token. A signing failure rolls back the changes and preserves the prior session.

Older clients may still target a specific session with `replaceSessionId` and
a fresh `recoveryProof`. For Google, the server stores that target in the
one-time OAuth state as `login:replace:<uuid>` and ignores targets in the
exchange body. The target must match the locked user's session ID. A mismatch
returns `409 session_already_active` with `activeSessionId` for a live session
or `409 session_changed` otherwise. This protects newer logins against delayed
requests from older clients. Ordinary sign-ins omit the target.

Tokens with the old `sid` fail subsequent authentication after replacement; retained
streams close when their existing authentication recheck detects the change.
The legacy/unbound-token limitation above remains separate retirement work, so
replacement does not establish revocation of every historical token format.
The login, `/me`, profile-save and setup surfaces use
[driver-profile-response.js](../../server/lib/driver-profile-response.js): explicit
public fields, session ID, settings revision, selected services and active primary
vehicle. Whole database rows, credentials and Shortcut secrets are not serialized.

When a verified Google owner adopts an unverified password account, the server
revokes the old password, clears the phone number and ends the old session.
It rechecks the [adoption decision](../../server/lib/auth/identity-policy.js)
under credential and owner locks to avoid repeating that cleanup. A subsequent
verified Google sign-in rotates the session normally. Linking, account creation
and session admission commit together.

## Interrupted login recovery

Before password login or Google code exchange, the web client saves a fresh
256-bit random proof in a separate localStorage record for that attempt. Records
contain no password or Google authorization code. Independent keys prevent two
same-origin tabs from overwriting each other's pending proof. If durable storage
fails, the client stops before sending a request that could create a session.

The server stores only the SHA-256 proof digest in `auth_login_attempts`, with an
attempt identity, status and session binding. Claiming an attempt precedes
credential verification or the one-time Google exchange. The final transaction
locks the attempt before credentials and the user, then commits the session and
completed receipt together. Duplicate attempts do not repeat authentication or
consume another Google code. An expired or cancelled attempt cannot commit.

Recovery returns the original session only while its recorded session ID still
matches the live user session. It preserves session start, last activity, current
snapshot and MAIN pointers. Reissued JWTs retain the original issued time and
expiry, and Google results retain their terms/adoption flags. No password, Google
code or replacement session is needed to recover a response lost in transit.
Saved-session hydration with an explicit `termsAccepted: false` restores the terms
step before publishing authenticated React state. A saved session at the Google
callback resumes through that session instead of exchanging its consumed code.
An expired saved credential at the callback returns the driver to the sign-in form.
During Google terms acceptance, a `401` from either the account check or the
profile save clears the current credential and returns to sign-in immediately.
A temporary connection failure leaves terms acceptance available to retry.

After an interrupted sign-in or on reopening the app, the browser makes one
automatic recovery request if there is exactly one saved attempt to recover,
no active account and no pending logout. It sends the proof without resending
the password or Google code. If recovery is still pending or unavailable, the
browser keeps the proof and offers **Try again** and **Cancel sign-in**.

The client sends `endIfMissing: true` only after its own submission was
interrupted or once the attempt is at least 30 seconds old. This gives a
fresh request from another tab time to reach the server. A storage event
from another tab does not start automatic recovery.

| Attempt state | Recovery response |
|---|---|
| Completed and still current | `200` with the original live session |
| Still processing | `202` even with `endIfMissing: true` |
| Unknown proof | `202` by default. With `endIfMissing: true`, the server atomically records cancellation for the unclaimed proof and returns `410`. A late request cannot claim it. |
| Failed, cancelled, expired or superseded | `410`. The browser can discard the proof and allow a fresh sign-in. |

If the original login claims the proof first, recovery leaves that attempt
intact. **Cancel sign-in** can end a processing attempt or clear its completed
session. The server records cancellation before the client
discards its proof, including when the initial request has not reached the server.
The browser retains cancellation in a separate record so a concurrent successful
response cannot delete it while removing its own recovery record. It checks the
attempt again after token storage and when other tabs update storage, clearing
only the associated session if cancellation won. For a completed attempt, server
cancellation clears only its matching session. Logout,
password reset, session expiry or a later session also invalidate recovery through
the same session binding. Recovery responses use `Cache-Control: no-store`; proofs
are bearer credentials and must never appear in URLs, logs or public evidence.

The [login-recovery migration](../../migrations/20261005_login_recovery.sql)
creates `auth_login_attempts`. Ordinary sign-ins from older clients that omit
the proof also replace the previous session, but lose the ability to recover
a completely lost response.

## Client transitions and long-lived requests

[auth-context.tsx](../../client/src/contexts/auth-context.tsx) publishes password
and Google login through one provider path. Token storage uses
[storageKeys.ts](../../client/src/constants/storageKeys.ts); localStorage contains
the token and React owns current profile/vehicle state. Captured generation,
request and token identities reject late hydration/save/login responses after
an account change. Successful response ownership is checked before publication.

The root and protected routes open the sign-in form while initial `/me`
verification is pending. A successful check restores the requested driver
page. A temporary failure or a 15-second timeout keeps the stored token and
saved data. The form offers **Continue saved sign-in** and **Sign out of saved
account** inline. Returning to the foreground or reconnecting can retry
verification. The form enables a fresh password or Google sign-in once the
earlier session or pending attempt is resolved.

A `401` for the currently stored token clears that credential locally.
Briefing and active-event requests act on the HTTP status as soon as headers arrive.
A delayed or incomplete error body cannot hold the driver on the private page. A delayed response for
an older token cannot sign out the current driver. The server enforces the
one-hour inactivity and two-hour absolute session limits.

Logout tears down local auth immediately, cancels/clears queries, closes SSE and
clears saved snapshot/Strategy state before the server call completes. Its captured
credential is kept only under `PENDING_LOGOUT_TOKEN` until logout returns success
or `401`; it is never used to hydrate private state. Failed or 15-second timed-out
requests show **Finish signing out** on the sign-in form, with an explicit retry
that also works after reload or in another same-origin tab. No automatic retry
loop or replacement login is started. A late response can remove only its own
pending credential and cannot clear a later login or newer pending logout.
Cross-tab token/logout events clear the previous owner immediately,
then hydrate the currently stored token. Location, MAIN setup, Coach and query
owners also fence their asynchronous work; clearing one React state alone does
not prevent another provider from restoring stale data.

`requireAuthAllowQueryToken` supports existing browser EventSource query-token
transport by moving the token into the authorization header before the same
checks. It does not create a second authentication policy. Query-token transport
is still present; the planned ticket/cookie migration has not landed here.

`isRequestAuthCurrent(req)` revalidates an already-authenticated long-lived
request without touching activity: current credential signature/expiry, captured
user/session, fresh stored session, and clock policy must agree. Agents recheck
the configured secret and captured identity/token source. It fails closed on
errors. Stream callers own when to invoke it and close transport; see
[the MAIN trace](ai-pipeline.md) and the actual SSE route for integration.

Agent requests (`x-vecto-agent-secret` or `x-claude-bridge-token`) use the configured
system identity and `tokenSource`, not a driver's session. `requireAgentOnly`
restricts administrative surfaces. `optionalAuth` verifies presented credentials
but is not interchangeable with the live-session-enforcing `requireAuth`.

## Constraints and evidence

The server stores one current session per user. There is no
refresh-token endpoint or JWT blacklist. Session checks are
lazy; no background job is required to delete accounts, and logout must never
DELETE `users` because dependent account data must survive. Historical April
“zombie snapshot” fixes established the need for both provider cleanup and auth
checks; current generation/session fences extend that same ownership principle.

Rate limits are defined by [rate-limit.js](../../server/middleware/rate-limit.js)
and mounted middleware; this route has account lockout but no separate login
limiter. Do not treat old proposed hardening checklists as implemented features.
OAuth profile incompleteness now blocks MAIN admission until required saved
setup is ready; the profile flag alone does not prove readiness.

Regression sources: `tests/auth/`, `tests/auth-token-validation.test.js`,
`tests/strategy/main-run-admission.test.js`, and client auth/setup/profile lifecycle
suites. These cover transaction rollback, reset replay, delayed logout, concurrent
login and Google adoption, signup-to-first-login, token-signing rollback,
59-minute return, 61-minute expiry, session-clock races, revision conflicts and owner transitions.
The long-lived request helper tests actual JWT/legacy/agent verification with a
mocked session store; transport lifecycle is tested separately by its caller.

Local SQL tests use isolated databases and synthetic account rows. PGlite's single
connection does not reproduce PostgreSQL lock scheduling across multiple server
processes; separate PostgreSQL connection tests cover the recovery lock races.
Browser checks intercept API responses and do not establish production acceptance.
Recovery depends on retaining the saved proof. After deleting browser storage,
losing the device, or using an older client without proof, the original response
cannot be recovered through that mechanism. A fresh verified login starts a
new session immediately, without waiting for the old one to expire.
