> Session contract updated December 25, 2026. See [authentication](../../../docs/architecture/AUTH.md) for verification boundaries.

# Auth API (`server/api/auth/`)

## Purpose

Full authentication system with JWT tokens, session management, password reset, and profile management.

## Files

| File | Route | Purpose |
|------|-------|---------|
| `auth.js` | `/api/auth/*` | All authentication endpoints |

## Endpoints

### Authentication
```
POST /api/auth/register         - Create new driver account
POST /api/auth/login            - Authenticate with email/password
POST /api/auth/login/recovery   - Recover an interrupted login's original session
POST /api/auth/login/recovery/cancel - Cancel only the saved login attempt
POST /api/auth/logout           - End session (clear session_id, preserves data)
POST /api/auth/token            - Generate JWT (DEV ONLY, disabled in prod)
```

### Social Login
```
GET  /api/auth/google           - Begin Google OAuth with one-time state
POST /api/auth/google/exchange  - Verify Google identity and admit a session
GET  /api/auth/apple            - Apple Sign In redirect (stub → returns error)
```

One successful Google exchange signs the driver in even if another device is
still signed in. Apple remains a stub.
See [the complete contract](../../../docs/architecture/AUTH.md) for account
adoption, incomplete profiles, recovery and terms handling.

### Password Management
```
POST /api/auth/forgot-password  - Request password reset (email or SMS)
POST /api/auth/reset-password   - Reset password with token/code
```

### Profile
```
GET  /api/auth/me               - Get current user profile
PUT  /api/auth/profile          - Update profile
```

## Session Architecture

Three-table architecture for clean separation of concerns:

| Table | Purpose | Lifecycle |
|-------|---------|-----------|
| `driver_profiles` | **Identity** - who you are | Forever (created at signup) |
| `users` | Permanent identity and current session pointer | Row survives logout/TTL; session fields expire |
| `snapshots` | **Activity** - what you did when | Forever (historical record) |

### Session Flow

**Password login**
1. Verify credentials against `driver_profiles` and `auth_credentials`.
2. Recheck the password hash and lockout under the credential lock.
3. Lock the owner row and rotate the session. Reset its clocks and clear the current snapshot and MAIN pointers.
4. Sign the session-bound JWT within the transaction. Commit before returning the token and public profile and vehicle fields.

Registration leaves `session_id` null; the web client asks the driver to sign in.
The registration compatibility token is bound to an unused session ID and cannot
authenticate the account.

> **CRITICAL (2026-01-05):** Login uses UPDATE, NOT DELETE+INSERT!
> DELETE caused CASCADE delete of `driver_profiles` and `auth_credentials`, destroying all user data.

**Logout:**
1. UPDATE only the request's current session: clear session, snapshot and MAIN pointers
2. Preserves user row - does NOT delete (prevents cascade data loss)
3. Client clears JWT from localStorage

**Session Expiration (handled by `requireAuth` middleware):**
- Sliding window: 60 min from `last_active_at`
- Hard limit: 2 hours from `session_start_at`
- If expired: UPDATE `users` row to clear session, return 401

### One current session

Successful password and Google sign-ins replace the previous session without
another confirmation. The owner lock ensures the last sign-in to commit owns
the session. Account data and saved offers survive. Tokens bound to the
previous session fail authentication. A delayed logout or recovery cannot
affect the new session. See [authentication](../../../docs/architecture/AUTH.md)
for the limitations of older tokens without session binding.

### Interrupted sign-in

`POST /login/recovery` takes the saved `recoveryProof`. An unknown proof
returns `202` by default. With `endIfMissing: true`, the server can atomically
record cancellation for an unclaimed proof and return `410`, blocking a late
login. This option leaves processing attempts (`202`) and completed live
sessions (`200`) intact. Use `POST /login/recovery/cancel` for explicit
cancellation of an existing attempt.

## Security

### Password Requirements
- Minimum 8 characters
- At least one uppercase letter
- At least one lowercase letter
- At least one number

### Account Lockout
- 5 failed login attempts → 15-minute lockout
- Successful login resets failed attempt counter

### Production Restrictions
- `POST /api/auth/token` returns 403 in production (dev-only endpoint)
- Detection: `NODE_ENV === 'production'` OR `REPLIT_DEPLOYMENT === '1'`

## Response Shapes

### Login/Register Success

Both return `ok`, `token` and the explicit public
[`driverProfileResponse`](../../lib/driver-profile-response.js) projection:
`user`, `sessionId`, `settingsRevision`, `profile` and `vehicle`. Whole database
rows and credentials are never serialized. Login returns a session-bound JWT;
registration has the non-authenticating token and null session described above.

### Stale target from an older client (409)

Older clients that supply `replaceSessionId` must also supply a fresh recovery
proof. Google binds the target to one-time OAuth state. If the target no
longer matches, the server preserves the current session and returns
`session_already_active` with `activeSessionId` for a live session, or
`session_changed` otherwise. Ordinary sign-ins omit the target.

### Session Expired (401)
```json
{
  "error": "session_expired",
  "message": "Session expired due to inactivity. Please log in again."
}
```

## Connections

- **Uses:** `../../lib/auth/password.js` for password hashing
- **Uses:** `../../lib/auth/email.js` for transactional emails
- **Uses:** `../../lib/auth/sms.js` for SMS verification
- **Uses:** `../../middleware/auth.js` for `requireAuth` middleware
- **Creates:** `users` rows for session management
- **Creates:** `driver_profiles` rows for identity
- **Creates:** `auth_credentials` rows for password storage

## Import Paths

```javascript
// Database
import { db } from '../../db/drizzle.js';
import { users, driver_profiles, auth_credentials } from '../../../shared/schema.js';

// Auth utilities
import { hashPassword, verifyPassword } from '../../lib/auth/password.js';
import { sendPasswordResetEmail } from '../../lib/auth/email.js';

// Middleware
import { requireAuth } from '../../middleware/auth.js';
```

## Logging Conventions (matrixLog Tier 3 — 2026-05-02)

This module uses the `matrixLog` 8-field structured logger (`server/logger/matrix.js`). All log lines in `auth.js` emit:

```
[AUTH] [<connection>] [<action>] [<location>] -> <message>
```

### Categories used

- `category: 'AUTH'` — base category for all auth-flow lines
- `connection`: `'DB'` for `auth_credentials` / `driver_profiles` / `users` writes; `'API'` for OAuth callbacks; omitted for in-process operations
- `action`: `LOGIN_ATTEMPT`, `LOGIN_SUCCESS`, `LOGIN_FAIL`, `TOKEN_ISSUE`, `PASSWORD_HASH`, `REGISTER`, `RESET_REQUEST`, `RESET_COMPLETE`, etc.
- `location`: `auth.js:<functionName>` (e.g., `auth.js:generateAuthToken`)

### Redaction policy

Per Tier 3 plan §3 (`docs/review-queue/PLAN_matrixlog-tier3-auth-location-strategy-2026-05-02.md`) and matrixLog spec at `server/logger/matrix.js:26-39`:

- **Email** — never appears in messages. Dropped entirely.
- **UserId** — `userId.substring(0, 8)` 8-char hex prefix IS permitted in messages for real-time DX correlation (per 2026-05-02 spec amendment). Full UUID never appears in messages.
- **Password / hash** — never logged.
- **Address (formattedAddress)** — never appears in messages. Field-presence boolean (`address_present: true/false`) may be logged.

### Correlation in JSON sidecar

When `LOG_FORMAT=json|both` (env var), the structured payload includes `category`, `action`, `location`, plus any `request_id` / `snapshot_id` / `user_id` from `withContext(...)` binding. Full UUIDs are allowed in JSON output for log-pipeline correlation; only pretty/console output is constrained.

---

*Updated: 2026-01-05 - Session architecture implementation*
*Updated: 2026-05-02 - matrixLog Tier 3 logging conventions added*
