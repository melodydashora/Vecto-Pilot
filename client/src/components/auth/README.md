> **Last verified:** 2026-11-25 with browser fixtures and client authentication tests.

# Auth Components (`client/src/components/auth/`)

## Purpose

Authentication-related UI components for protecting routes and managing auth state.

## Files

| File | Purpose |
|------|---------|
| `ProtectedRoute.tsx` | Protects private routes while verifying saved sessions |
| `AuthRedirect.tsx` | Routes the root entry to sign-in or Strategy |
| `LoginRecovery.tsx` | Inline actions for retrying or cancelling a sign-in attempt |

## ProtectedRoute

A wrapper component that protects routes from unauthorized access.

**Behavior:**
1. Opens `/auth/sign-in` while the driver is signed out or a saved session awaits verification.
2. Preserves the requested driver route, query and fragment for the return from sign-in.
3. Renders private children when the driver is authenticated.

**Usage:**
```tsx
import ProtectedRoute from '@/components/auth/ProtectedRoute';

// In routes.tsx
<Route
  path="/co-pilot/*"
  element={
    <ProtectedRoute>
      <CoPilotLayout />
    </ProtectedRoute>
  }
/>
```

## AuthRedirect

Handles the root route after checking authentication.

**Behavior:**
1. Redirects an authenticated driver to `/co-pilot/strategy`.
2. Opens `/auth/sign-in` while the driver is signed out or a saved session awaits verification.

**Usage:**
```tsx
import AuthRedirect from '@/components/auth/AuthRedirect';

// In the root entry route
<Route path="/" element={<AuthRedirect />} />
```

## Dependencies

- `@/contexts/auth-context` - `useAuth` hook for auth state
- `react-router-dom` - Navigation and location
- `lucide-react` - Loading spinner icon

## Connections

`AuthProvider` retries an interrupted initial verification on explicit retry,
network recovery or foreground return. A verified mounted session does not trigger
a new login or workflow on focus. The server retains its existing 60-minute
inactivity window and two-hour absolute limit; the client does not extend either.
An actual `401` still clears the rejected session. Account transitions fence old
responses before they can change the new owner's state.

The form stays visible during saved-session checks, sign-out and password submission.
After a failed or timed-out check the driver can continue the saved sign-in or
explicitly sign out of the saved account. The page enables fresh password and
Google submissions once the previous attempt or session is resolved. A separate verified password or Google
login displays the server's existing-session warning with **Close other sessions
and sign in**. The action is explicit: ordinary sign-in does not replace another
live session.

Password replacement resubmits the entered credentials with the conflict's
session ID and a fresh recovery proof. Editing credentials clears the old
conflict. Google replacement starts fresh OAuth so Google verifies the account
again; the consumed authorization code is never reused. The server binds that
replacement to one-time OAuth state and checks that the targeted session still
belongs to the verified account. A newer session requires a new warning and
choice. Passwords are not persisted, and interrupted replacement uses the same
login recovery flow below. See [authentication](../../../../docs/architecture/AUTH.md)
for session-bound token invalidation and the legacy unbound-token limitation.

If server logout fails, the sign-in page shows **Finish signing out** and offers
an explicit retry. Private state and the active token are cleared immediately;
the separately stored pending-logout credential can only retry that logout, never
restore private UI. Success or `401` removes it. Requests time out after 15 seconds,
and recovery survives reload and synchronizes across same-origin tabs. Late logout
responses cannot clear a newer session or newer pending logout. Covered by
`tests/client/logout-recovery.test.tsx` with synthetic network and storage events.

Interrupted password/Google sign-in keeps a separate durable proof for each
attempt. `LoginRecovery` offers **Try again** to retrieve the original session
and **Cancel sign-in** to end that attempt safely. New login is blocked while its
outcome remains unknown. Recovery keeps original session/JWT clocks and Google
terms/adoption flags; cancellation survives reload and fences delayed responses.
The proof is removed only after token storage, a terminal result, or confirmed
server cancellation. See [authentication](../../../../docs/architecture/AUTH.md).

- **State from:** `../../contexts/auth-context.tsx`
- **Used by:** `../../routes.tsx`
- **Redirects to:** `/auth/sign-in` (from `../../pages/auth/`)

## See Also

- [`../pages/auth/README.md`](../../pages/auth/README.md) - Auth pages (sign in, register, etc.)
- [`../../contexts/auth-context.tsx`](../../contexts/README.md) - Auth context provider
