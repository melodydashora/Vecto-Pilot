// client/src/routes.tsx
// React Router configuration for co-pilot pages and authentication

import { lazy, Suspense, type ComponentType } from 'react';
import { createBrowserRouter, Navigate } from 'react-router-dom';
import CoPilotLayout from '@/layouts/CoPilotLayout';
import ProtectedRoute from '@/components/auth/ProtectedRoute';
import StrategyPage from '@/pages/co-pilot/StrategyPage';
import {
  SignInPage,
  SignUpPage,
  ForgotPasswordPage,
  ResetPasswordPage,
  TermsPage,
} from '@/pages/auth';
import { GoogleCallbackPage } from '@/pages/auth/google/Callback';
import AuthRedirect from '@/components/auth/AuthRedirect';
// 2026-08-21: Route-level error boundary — without an errorElement, a throw under
// any route match (e.g. a Google Maps marker constructor inside a StrategyMap
// effect) fell through to react-router's unbranded default error screen.
import RouteErrorBoundary from '@/components/RouteErrorBoundary';

// Keep sign-in and Strategy immediately available. A secondary page loads
// inside the existing layout, so tab changes never remount session providers.
function onDemand(load: () => Promise<{ default: ComponentType }>) {
  const Page = lazy(load);
  return {
    element: <Suspense fallback={<p role="status" className="p-5 text-center text-sm text-muted-foreground">Loading…</p>}>
      <Page />
    </Suspense>,
    errorElement: <RouteErrorBoundary />,
  };
}

const policyPage = onDemand(() => import('@/pages/co-pilot/PolicyPage'));

export const router = createBrowserRouter([
  // ═══════════════════════════════════════════════════════════════════════════
  // Root - Smart redirect based on auth state
  // - Authenticated users → /co-pilot/strategy
  // - Unauthenticated users → /auth/sign-in
  // ═══════════════════════════════════════════════════════════════════════════
  {
    path: '/',
    element: <AuthRedirect />,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Public Routes (no authentication required)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // /privacy is the canonical privacy-policy URL; /policy retained as an alias so
    // existing in-app links (AboutPage, GoogleCallback) stay valid.
    path: '/privacy',
    ...policyPage,
  },
  {
    path: '/policy',
    ...policyPage,
  },
  
  // 2026-02-13: Google OAuth Callback (PUBLIC - user is NOT authenticated when arriving from Google)
  {
    path: '/auth/google/callback',
    element: <GoogleCallbackPage />,
  },

  // 2026-02-13: Public Concierge page (passengers scan driver's QR code)
  {
    path: '/c',
    ...onDemand(() => import('@/pages/concierge/PublicConciergePage')),
  },
  {
    path: '/c/welcome',
    element: <Navigate to="/c" replace />,
  },
  {
    path: '/c/:token',
    ...onDemand(() => import('@/pages/concierge/PublicConciergePage')),
  },

  // 2026-04-02: Public landing/demo page — interactive feature showcase
  {
    path: '/demo',
    ...onDemand(() => import('@/pages/landing/LandingPage')),
  },

  // 2026-05-26: Public portfolio page — Melody's builder portfolio, resume, and live Vecto demo.
  {
    path: '/portfolio',
    ...onDemand(() => import('@/pages/portfolio/PortfolioPage')),
  },

  // 2026-05-15: Public in-car iPad kiosk experience — passenger education + QR triptych.
  // No auth required: iPad mounted in the car points to /welcome and the rider can interact without signing in.
  {
    path: '/welcome',
    ...onDemand(() => import('@/pages/welcome/WelcomePage')),
  },

  // Keep old bookmarks navigable after donation-page retirement.
  {
    path: '/welcome/support',
    element: <Navigate to="/welcome" replace />,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Public Auth Routes (no layout)
  // ═══════════════════════════════════════════════════════════════════════════
  {
    path: '/auth/sign-in',
    element: <SignInPage />,
  },
  {
    path: '/auth/sign-up',
    element: <SignUpPage />,
  },
  {
    path: '/auth/forgot-password',
    element: <ForgotPasswordPage />,
  },
  {
    path: '/auth/reset-password',
    element: <ResetPasswordPage />,
  },
  {
    path: '/auth/terms',
    element: <TermsPage />,
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Main App Routes (with CoPilotLayout) - PROTECTED
  // All co-pilot routes require authentication
  // ═══════════════════════════════════════════════════════════════════════════
  {
    path: '/co-pilot',
    element: (
      <ProtectedRoute>
        <CoPilotLayout />
      </ProtectedRoute>
    ),
    // Catches throws from ProtectedRoute/CoPilotLayout and any child without its
    // own errorElement. Replaces the whole layout, but stays branded + recoverable.
    errorElement: <RouteErrorBoundary />,
    children: [
      {
        index: true,
        element: <Navigate to="/co-pilot/strategy" replace />,
      },
      {
        path: 'strategy',
        element: <StrategyPage />,
        // Child-level boundary renders inside CoPilotLayout's <Outlet />, so a
        // Strategy-page crash keeps the bottom nav alive instead of white-screening.
        errorElement: <RouteErrorBoundary />,
      },
      {
        path: 'bars',
        ...onDemand(() => import('@/pages/co-pilot/VenueManagerPage')),
      },
      {
        path: 'briefing',
        ...onDemand(() => import('@/pages/co-pilot/BriefingPage')),
      },
      {
        path: 'intel',
        ...onDemand(() => import('@/pages/co-pilot/IntelPage')),
      },
      {
        path: 'about',
        ...onDemand(() => import('@/pages/co-pilot/AboutPage')),
      },
      {
        path: 'policy',
        ...policyPage,
      },
      {
        path: 'concierge',
        ...onDemand(() => import('@/pages/co-pilot/ConciergePage')),
      },
      {
        // 2026-04-25 (Phase A, Pass 1): dedicated Coach surface
        path: 'coach',
        ...onDemand(() => import('@/pages/co-pilot/CoachPage')),
      },
      {
        path: 'settings',
        ...onDemand(() => import('@/pages/co-pilot/SettingsPage')),
      },
      {
        // 2026-07-03 (todo #10): per-driver offer rules + shortcut token + offers
        path: 'analyze',
        ...onDemand(() => import('@/pages/co-pilot/QuickAnalyzePage')),
      },
      {
        path: 'offer-analyzer',
        ...onDemand(() => import('@/pages/co-pilot/OfferAnalyzerPage')),
      },
      {
        // Translation requests now go to the existing Coach voice/text surface.
        path: 'translate',
        element: <Navigate to="/co-pilot/coach" replace />,
      },
      // 2026-04-05: Hamburger menu pages
      {
        path: 'schedule',
        ...onDemand(() => import('@/pages/co-pilot/SchedulePage')),
      },
      {
        path: 'donate',
        element: <Navigate to="/co-pilot/strategy" replace />,
      },
      {
        path: 'help',
        ...onDemand(() => import('@/pages/co-pilot/HelpPage')),
      },
    ],
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Catch-all — redirect unknown paths to root
  // 2026-04-09: Replit's preview proxy can leak the port number into the URL
  // path (e.g., "/5000"), causing React Router to crash with no matching route.
  // This catch-all redirects any unmatched path back to "/" gracefully.
  // ═══════════════════════════════════════════════════════════════════════════
  {
    path: '*',
    element: <Navigate to="/" replace />,
  },
]);
