// client/src/layouts/CoPilotLayout.tsx
// Shared layout for all co-pilot pages with bottom navigation
// GlobalHeader and saved-setup review are shared across all co-pilot pages.
// NOTE: CoPilotProvider is now in App.tsx to persist across route changes

import React from 'react';
import { Outlet, useLocation as useRouteLocation, useNavigate } from 'react-router-dom';
import GlobalHeader from '@/components/GlobalHeader';
import { BottomTabNavigation } from '@/components/co-pilot/BottomTabNavigation';
import { Toaster } from '@/components/ui/toaster';
import { useLocation } from '@/contexts/location-context-clean';
import { useRunSetup } from '@/contexts/run-setup-context';
import { useCoPilot } from '@/contexts/co-pilot-context';
import { BriefingStatusNotice } from '@/components/briefing/BriefingStatusNotice';
import RunSetupSummary from '@/components/co-pilot/RunSetupSummary';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';

export default function CoPilotLayout() {
  const setup = useRunSetup();
  const location = useLocation();
  const { contextSnapshotId, briefingData, criticalError } = useCoPilot();
  const briefingError = briefingData.generationError || (criticalError?.type === 'briefing_failed'
    ? criticalError.details || criticalError.message || 'Required Briefing information could not be gathered.' : null);
  const navigate = useNavigate();
  const { pathname } = useRouteLocation();
  const coach = pathname.replace(/\/+$/, '') === '/co-pilot/coach';
  return (
    <div className={`flex flex-col bg-slate-50 text-foreground dark:bg-background ${coach ? 'h-dvh' : 'min-h-dvh'}`}>
      {/* 2026-04-16: WCAG 2.4.1 skip link — hidden until keyboard-focused */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:z-[100] focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:bg-white focus:text-black focus:rounded focus:shadow-lg"
      >
        Skip to main content
      </a>
      <GlobalHeader coach={coach} />
      <main id="main-content" className="main-content-with-header flex min-h-0 flex-1 flex-col">
        {!coach && <BriefingStatusNotice snapshotId={contextSnapshotId} isGathering={briefingData.isGathering}
          error={briefingError} updatesUnavailable={briefingData.isRetryExhausted} />}
        <Dialog open={setup.reviewOpen && location.locationRequested === true} onOpenChange={open => { if (!open) setup.dismissReview(); }}>
          <DialogContent className="max-h-[85dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl">
            <DialogTitle>Ready for your session?</DialogTitle>
            <DialogDescription className="sr-only">Review your preferences for this session. Strategy can start when your preferences and Briefing are ready.</DialogDescription>
            <RunSetupSummary />
          </DialogContent>
        </Dialog>
        <div className={coach ? 'flex min-h-0 flex-1 flex-col' : undefined}>
          {setup.view === 'editor' && <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-x-3 px-4 text-sm">
            <span className="text-muted-foreground">Preferences in progress</span>
            <Button variant="link" className="h-auto min-h-11 whitespace-normal px-0 py-2" disabled={setup.saving}
              onClick={() => { setup.reviewSetup(true); navigate('/co-pilot/strategy'); }}>Discard changes and review preferences</Button>
          </div>}
          <Outlet />
        </div>
      </main>

      <BottomTabNavigation />
      <Toaster />
    </div>
  );
}
