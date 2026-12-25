// Coach reads the owned Briefing while Strategy is pending. Read preferences
// back after a confirmed Offer Analyzer change without requesting a new run.
import RideshareCoach from '@/components/RideshareCoach';
import { CoachContextStatus, CoachSnapshotStatus } from '@/components/coach/CoachContextStatus';
import { useCoPilot } from '@/contexts/co-pilot-context';
import { useAuth } from '@/contexts/auth-context';
import { useRunSetup } from '@/contexts/run-setup-context';
import { useCoachSnapshot } from '@/hooks/coach/useCoachSnapshot';
import { useCallback } from 'react';

export default function CoachPage() {
  const { finishSave, run } = useRunSetup();
  const onOfferRulesSaved = useCallback(() => { void finishSave(); }, [finishSave]);
  const { lastSnapshotId, contextSnapshotId, strategyData, immediateStrategy, snapshotData, blocks, criticalError } = useCoPilot();
  // Before Strategy admission, Coach can read the current owned Briefing even
  // when a section failed. Keep an admitted Strategy paired with its snapshot.
  const sourceSnapshotId = lastSnapshotId || contextSnapshotId || undefined;
  const coachContext = useCoachSnapshot();
  const coachSnapshotId = coachContext.snapshot?.snapshot_id;
  const { user, sessionId } = useAuth();
  if (!user) return <div data-testid="coach-page-waiting-for-identity" />;

  // Only the verified source and its admitted clone share a conversation.
  const threadSnapshotId = lastSnapshotId && run?.snapshotId === lastSnapshotId && run.sourceSnapshotId &&
    (!contextSnapshotId || run.sourceSnapshotId === contextSnapshotId) && sessionId && run.sessionId === sessionId
    ? run.sourceSnapshotId : sourceSnapshotId;
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-2 px-2 py-2 sm:gap-3 sm:px-5 sm:py-4" data-testid="coach-page">
      <header className="flex shrink-0 items-center gap-2 px-1 sm:gap-4">
        <h1 className="text-lg font-semibold tracking-tight sm:text-xl">Coach</h1>
        <CoachSnapshotStatus context={coachContext} />
        <CoachContextStatus snapshotId={sourceSnapshotId} coachSnapshotId={coachSnapshotId} />
      </header>
      {criticalError && <p role="status" className="px-1 text-xs text-amber-800 dark:text-amber-300">Some current data is unavailable.</p>}
      <RideshareCoach
        key={`${user.userId}:${sessionId ?? ''}`}
        sessionId={sessionId ?? undefined}
        threadSnapshotId={threadSnapshotId}
        userId={user.userId}
        snapshotId={sourceSnapshotId}
        coachSnapshotId={coachSnapshotId}
        onRefreshCoachSnapshot={coachContext.refreshForReply}
        strategyId={strategyData?.strategyId || undefined}
        strategy={immediateStrategy ?? undefined}
        snapshot={snapshotData}
        blocks={blocks}
        strategyReady={!!immediateStrategy}
        onOfferRulesSaved={onOfferRulesSaved}
      />
    </div>
  );
}
