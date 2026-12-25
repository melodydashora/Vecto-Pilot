import type { SavedSnapshot } from '@/contexts/run-setup-context';

// Only canonical setup can confirm readiness. An aggregate completion or
// an earlier successful location capture is never sufficient on its own.
export function hasPreparedBriefing(snapshot: SavedSnapshot | null | undefined): snapshot is SavedSnapshot {
  return snapshot?.ready === true && snapshot.briefingReady === true &&
    !snapshot.sourceExpired && !snapshot.briefingFailed &&
    (snapshot.briefingStatus === undefined || snapshot.briefingStatus === 'complete');
}
