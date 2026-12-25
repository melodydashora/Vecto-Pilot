// client/src/components/auth/AuthRedirect.tsx
// Smart redirect component that routes based on authentication state

import { Navigate } from 'react-router-dom';
import { useAuth } from '@/contexts/auth-context';

/**
 * AuthRedirect - Routes users based on their authentication state
 *
 * - If authenticated: Go to /co-pilot/strategy
 * - While signed out or verifying a saved session: Show the sign-in page.
 */
export default function AuthRedirect() {
  const { isAuthenticated } = useAuth();

  // Route based on auth state
  if (isAuthenticated) {
    return <Navigate to="/co-pilot/strategy" replace />;
  }

  return <Navigate to="/auth/sign-in" replace />;
}
