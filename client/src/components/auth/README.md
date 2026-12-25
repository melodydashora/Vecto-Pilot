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
Google submissions once the previous attempt or session is resolved.

One successful password or Google sign-in replaces a session on another device
immediately. The driver sees no extra confirmation and never needs a second
Google exchange to close the prior session. The client saves neither passwords
nor Google authorization codes. See [authentication](../../../../docs/architecture/AUTH.md)
for session-bound token invalidation and the legacy unbound-token limitation.

If server logout fails, the sign-in page shows **Finish signing out** and offers
an explicit retry. Private state and the active token are cleared immediately;
the separately stored pending-logout credential can only retry that logout, never
restore private UI. Success or `401` removes it. Requests time out after 15 seconds,
and recovery survives reload and synchronizes across same-origin tabs. Late logout
responses cannot clear a newer session or newer pending logout. Covered by
`tests/client/logout-recovery.test.tsx` with synthetic network and storage events.

After an interrupted sign-in, the browser checks once automatically using
the saved proof. It also checks on return when one saved attempt needs
recovery and no account is active. This check never resends a password or
Google code. It can recover the original live session or end an attempt the
server never received so the driver can sign in again.

If the server is still processing the request or recovery is unavailable,
`LoginRecovery` offers **Try again** and **Cancel sign-in**. The browser keeps
the proof until it stores the token, receives a terminal result or confirms
cancellation. Recovery preserves the original session and token expiry and
Google terms and adoption flags. See [authentication](../../../../docs/architecture/AUTH.md).

- **State from:** `../../contexts/auth-context.tsx`
- **Used by:** `../../routes.tsx`
- **Redirects to:** `/auth/sign-in` (from `../../pages/auth/`)

## See Also

- [`../pages/auth/README.md`](../../pages/auth/README.md) - Auth pages (sign in, register, etc.)
- [`../../contexts/auth-context.tsx`](../../contexts/README.md) - Auth context provider
