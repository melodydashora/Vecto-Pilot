// client/src/pages/co-pilot/StrategyPage.tsx
// Strategy page with AI recommendations, smart blocks, and coach chat

import React, { useState, useEffect, useMemo } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  MapPin,
  Navigation,
  Clock,
  AlertCircle,
  RefreshCw,
  ThumbsUp,
  ThumbsDown,
  MessageSquare
} from 'lucide-react';
import { useLocation as useLocationContext } from '@/contexts/location-context-clean';
import { formatCoordinate, normalizeCoordinates } from '@shared/coordinates.js';
import { useToast } from '@/hooks/useToast';
import { FeedbackModal } from '@/components/FeedbackModal';
// 2026-04-26 PHASE B: MapTab renamed to StrategyMap and moved into a strategy/
// subdirectory. Strategy is the only consumer; the standalone /co-pilot/map
// route and bottom-nav Map tab were deleted in this phase.
import StrategyMap, { type MapEvent } from '@/components/strategy/StrategyMap';
import { PreviousStrategyCard } from '@/components/strategy/PreviousStrategyCard';
import { StrategyText } from '@/components/strategy/StrategyText';
import { hasStrategySourceTimes, validSourceTimestamp } from '@/lib/strategy-source-time';
import { StrategySourceTime } from '@/components/strategy/StrategySourceTime';
import { StrategyPreparationStatus } from '@/components/strategy/StrategyPreparationStatus';
import { useActiveEventsQuery } from '@/hooks/useBriefingQueries';
// 2026-04-26 PHASE F: traffic incidents layer source
import { useTrafficIncidents } from '@/hooks/useTrafficIncidents';
import type { Venue } from '@/hooks/useBarsQuery';
import { SmartBlocksStatus } from '@/components/SmartBlocksStatus';
// 2026-01-09: Renamed from BarsTable for disambiguation
import BarsDataGrid from '@/components/BarsDataGrid';
import { GreetingBanner } from '@/components/co-pilot/GreetingBanner';
import { useCoPilot } from '@/contexts/co-pilot-context';
import { useStrategyLoadingMessages } from '@/hooks/useStrategyLoadingMessages';
import { logAction as logActionHelper, filterHighValueSpacedBlocks, type FilterableEvent } from '@/utils/co-pilot-helpers';
import type { SmartBlock } from '@/types/co-pilot';
import { useAuth } from '@/contexts/auth-context';
import { useRunSetup } from '@/contexts/run-setup-context';
import { hasPreparedBriefing } from '@/lib/strategy-readiness';
import { useVenueFeedback } from '@/hooks/useVenueFeedback';

interface BriefingEvent extends FilterableEvent {
  event_type?: string;
  subtype?: string;
  title?: string;
  venue?: string;
  location?: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  impact?: 'high' | 'medium' | 'low';
  [key: string]: unknown;
}

interface MapBar {
  name: string;
  type: string;
  address: string;
  expenseLevel: string | null;
  expenseRank: number | null;
  isOpen: boolean;
  closingSoon: boolean;
  minutesUntilClose: number | null;
  lat: number;
  lng: number;
  placeId?: string;
  rating?: number | null;
  closedGoAnyway?: boolean;
  closedReason?: string | null;
}

export default function StrategyPage() {
  const locationContext = useLocationContext();
  const { toast } = useToast();
  const { user, token } = useAuth();
  const runSetup = useRunSetup();

  // Get shared state from context
  const {
    coords,
    lastSnapshotId,
    strategyData,
    immediateStrategy,
    previousStrategy,
    previousBlocksData,
    strategyError,
    historicalMap,
    rememberMap,
    isStrategyFetching,
    snapshotData: _snapshotData,
    blocks,
    blocksData,
    isBlocksLoading,
    blocksError,
    barsData,
    refetchBlocks,
    enrichmentProgress,
    strategyProgress,
    enrichmentPhase,
    pipelinePhase,
    timeRemainingText,
    briefingData,
    criticalError,
    timezone
  } = useCoPilot();
  const readyContextId = locationContext.contextReady ? locationContext.lastSnapshotId : null;
  const briefingHeld = !!briefingData?.generationError || !!briefingData?.isRetryExhausted || criticalError?.type === 'briefing_failed';
  const replacementFailed = !briefingHeld && (!!strategyError || strategyData?.status === 'error' || strategyData?.status === 'failed');
  const savedAdvice = replacementFailed && !!lastSnapshotId && strategyData?.snapshotId === lastSnapshotId &&
    strategyData.status === 'error' && strategyData.error === 'strategy_failed' && strategyData.failedStep === 'venues' &&
    strategyData.briefingStatus === 'complete' && strategyData.strategyFresh === false &&
    hasStrategySourceTimes(strategyData) && validSourceTimestamp(strategyData.generatedAt)
    ? strategyData.savedStrategyForNow?.trim() : null;
  const refreshStrategy = async () => {
    if (!readyContextId) return;
    let snapshotId = readyContextId;
    if (!runSetup.canContinue) {
      if (runSetup.loading || runSetup.saving || runSetup.starting) return;
      if (!runSetup.error || runSetup.saveUnconfirmed || runSetup.unsavedEditors.length) {
        runSetup.reviewSetup();
        return;
      }
      const canonical = await runSetup.reload();
      if (!canonical || canonical.currentContextPending || !hasPreparedBriefing(canonical.currentSnapshot)) return;
      snapshotId = canonical.currentSnapshot.snapshot_id;
    }
    // An explicit start accepts the verified saved settings in this same action.
    // The provider's synchronous state ref still rejects drafts or stale reads.
    if (!runSetup.confirmPreferences()) return;
    await runSetup.continueWithSavedPreferences(snapshotId);
  };
  const venueFeedback = useVenueFeedback(lastSnapshotId, blocksData?.rankingId);
  const confirmedBlocks = venueFeedback.state && venueFeedback.state.scope_revision > 0 ? venueFeedback.state.blocks : null;
  const currentBlocks = confirmedBlocks ?? blocks;
  const [undoError, setUndoError] = useState<string | null>(null);

  // 2026-04-26: Embedded-MapTab data prep. Memos lifted from MapPage.tsx
  // verbatim — same field names, same dedup logic, same type shapes.
  // 2026-05-06: MapPage was removed in Phase B; this is now the sole
  // consumer. Refactor into a shared hook if a second consumer appears.
  const { data: activeEventsData } = useActiveEventsQuery(lastSnapshotId);
  // 2026-04-26 PHASE F: TomTom traffic incidents from briefing payload
  // (filtered to incidents that have coords; off-by-default in the map UI).
  const trafficIncidents = useTrafficIncidents();

  const filteredBars = React.useMemo(() => {
    const allBars: Venue[] = [...(barsData?.venues || []), ...(barsData?.lastCallVenues || [])];

    const seen = new Set<string>();
    const uniqueBars = allBars.filter(bar => {
      const key = bar.placeId || `${bar.name}-${bar.lat}-${bar.lng}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const openPremiumBars = uniqueBars.filter(bar => {
      if (bar.expenseRank == null || bar.expenseRank < 2) return false;
      return bar.isOpen === true || bar.closedGoAnyway === true;
    });

    const mappedBars: MapBar[] = openPremiumBars.map(bar => ({
      name: bar.name,
      type: bar.type,
      address: bar.address,
      expenseLevel: bar.expenseLevel,
      expenseRank: bar.expenseRank,
      isOpen: bar.isOpen === true,
      closingSoon: bar.closingSoon,
      minutesUntilClose: bar.minutesUntilClose,
      lat: bar.lat,
      lng: bar.lng,
      placeId: bar.placeId,
      rating: bar.rating,
      closedGoAnyway: bar.closedGoAnyway,
      closedReason: bar.closedReason,
    }));

    return mappedBars;
  }, [barsData]);

  const mapVenues = useMemo(() => currentBlocks.map((block, idx) => ({
    id: block.placeId || `${idx}`,
    name: block.name,
    lat: block.coordinates.lat,
    lng: block.coordinates.lng,
    distance_miles: block.estimatedDistanceMiles,
    drive_time_min: block.driveTimeMinutes,
    est_earnings_per_ride: block.estimatedEarningsPerRide ?? block.estimatedEarnings ?? undefined,
    rank: idx + 1,
    value_grade: block.valueGrade,
  })), [currentBlocks]);

  const mapEvents: MapEvent[] = useMemo(() => (activeEventsData?.events || []).map((e: BriefingEvent): MapEvent => ({
    title: e.title as string,
    venue: e.venue as string | undefined,
    address: e.address as string | undefined,
    event_start_date: e.event_start_date as string | undefined,
    event_end_date: e.event_end_date,
    event_start_time: e.event_start_time as string | undefined,
    event_end_time: e.event_end_time as string | undefined,
    // Absence means a legacy wall-clock record; an explicitly unresolved ISO
    // value means unknown. Preserve that distinction for the shared projector.
    ...(Object.prototype.hasOwnProperty.call(e, 'start_time_iso') ? { start_time_iso: e.start_time_iso } : {}),
    end_time_iso: e.end_time_iso,
    timezone: e.timezone,
    event_end_conflict: e.event_end_conflict,
    event_variants: e.event_variants,
    latitude: e.latitude as number | undefined,
    longitude: e.longitude as number | undefined,
    impact: e.impact as 'high' | 'medium' | 'low' | undefined,
    subtype: e.subtype as string | undefined,
  })), [activeEventsData?.events]);

  // Retain the last completed run's map as dated history during setup. This
  // local display record never enables queries, venue actions or generation.
  React.useEffect(() => {
    const locationMatches = !locationContext.lastSnapshotId || locationContext.lastSnapshotId === lastSnapshotId ||
      locationContext.lastSnapshotId === runSetup.run?.sourceSnapshotId;
    if (coords && lastSnapshotId && strategyData?.status === 'ok' && locationMatches) {
      rememberMap({ sourceSnapshotId: lastSnapshotId, props: { driverLat: coords.latitude, driverLng: coords.longitude,
        venues: mapVenues, bars: filteredBars, events: mapEvents, incidents: trafficIncidents,
        snapshotId: lastSnapshotId, timezone: timezone ?? undefined, isLoading: false } });
    }
  }, [coords, lastSnapshotId, strategyData?.status, rememberMap, mapVenues, filteredBars, mapEvents, trafficIncidents, timezone,
    locationContext.lastSnapshotId, runSetup.run?.sourceSnapshotId]);
  const contextChanged = !!locationContext.lastSnapshotId && locationContext.lastSnapshotId !== lastSnapshotId &&
    locationContext.lastSnapshotId !== runSetup.run?.sourceSnapshotId;
  const previousMap = (!immediateStrategy || strategyData?.status === 'pending_blocks' || contextChanged) &&
    previousStrategy?.sourceSnapshotId === historicalMap?.sourceSnapshotId ? historicalMap : null;

  // Confirmed replacement order comes from the saved ranking. Initial display
  // uses the existing A/B policy with preferred one-mile spacing.
  const filteredBlocks = useMemo(() => {
    if (confirmedBlocks) return confirmedBlocks;
    if (!blocks || blocks.length === 0) return [];
    return filterHighValueSpacedBlocks(blocks.map(block => ({ ...block })), 1.0, 3);
  }, [blocks, confirmedBlocks]);

  // Track how many blocks were filtered out
  const filteredOutCount = Math.max(0, currentBlocks.length - filteredBlocks.length);

  // Feedback modal state
  const [feedbackModal, setFeedbackModal] = useState<{
    isOpen: boolean;
    sentiment: 'up' | 'down' | null;
    block: SmartBlock | null;
    blockIndex: number | null;
  }>({
    isOpen: false,
    sentiment: null,
    block: null,
    blockIndex: null,
  });

  // Strategy feedback modal state
  const [strategyFeedbackOpen, setStrategyFeedbackOpen] = useState(false);

  useEffect(() => {
    setFeedbackModal({ isOpen: false, sentiment: null, block: null, blockIndex: null });
    setUndoError(null);
  }, [user?.userId, token, lastSnapshotId, blocksData?.rankingId]);

  const isUpdating = locationContext?.isLoading || locationContext?.isUpdating || false;
  const waitingForBriefing = locationContext.locationError?.code === 'briefing_pending' &&
    !briefingData?.generationError && !briefingData?.isRetryExhausted && !runSetup.error;
  const completedForCurrentSource = !readyContextId && !!locationContext.lastSnapshotId &&
    briefingData?.completedSnapshotId === locationContext.lastSnapshotId;
  const confirmingBriefing = completedForCurrentSource && runSetup.loading;
  const checkingSession = !coords && !runSetup.setup && !!runSetup.loading;
  const preparingContext = checkingSession || (isUpdating && !locationContext.locationError) || waitingForBriefing || confirmingBriefing;
  const generatingStrategy = !!coords && !preparingContext && !locationContext.locationError &&
    !replacementFailed && !runSetup.error && (runSetup.starting || (!!runSetup.run && !immediateStrategy));
  const strategyActionReady = !!coords && !!readyContextId && runSetup.canContinue &&
    !briefingHeld && !runSetup.error && !preparingContext && !generatingStrategy;
  const canRetrySetupRead = !!runSetup.error && !runSetup.loading && !runSetup.saving &&
    !runSetup.saveUnconfirmed && !runSetup.unsavedEditors?.length;
  const needsSetupReview = !runSetup.canContinue && !canRetrySetupRead && !runSetup.loading && !runSetup.saving && !runSetup.starting;
  const strategyActionDisabled = !coords || preparingContext || briefingHeld || runSetup.starting || !readyContextId || !!runSetup.loading || !!runSetup.saving;
  const strategyActionLabel = runSetup.starting ? 'Starting Strategy…'
    : needsSetupReview ? 'Review preferences'
      : replacementFailed ? 'Retry Strategy'
        : previousStrategy || immediateStrategy ? 'Refresh Strategy' : 'Continue Strategy';
  const preparationPhase = preparingContext ? 'preparing'
    : generatingStrategy ? (runSetup.starting ? 'starting' : 'generating')
      : strategyActionReady && !immediateStrategy && !replacementFailed ? 'ready' : null;
  // Cycling loading messages for strategy generation
  const loadingMessages = useStrategyLoadingMessages({ pipelinePhase, timeRemainingText });

  // Log action wrapper
  const logAction = (action: string, blockId?: string, dwellMs?: number, fromRank?: number) => {
    logActionHelper(blocksData?.rankingId, action, blockId, dwellMs, fromRank);
  };

  // Log view action when blocks are loaded
  useEffect(() => {
    if (blocks && blocks.length > 0 && blocksData?.rankingId) {
      logAction('blocks_viewed');
      console.log(`📊 Logged view action for ${blocks.length} blocks (ranking: ${blocksData.rankingId})`);
    }
  }, [blocksData?.rankingId]);

  // Track dwell time for each block using IntersectionObserver
  useEffect(() => {
    const rankingId = blocksData?.rankingId;
    if (!filteredBlocks.length || !rankingId) return;
    const observers: IntersectionObserver[] = [];
    const starts = new Map<string, number>();
    let active = true;
    const elements = Array.from(document.querySelectorAll<HTMLElement>('[data-place-id]'));
    filteredBlocks.forEach((block, index) => {
      const placeId = block.placeId;
      if (!placeId) return;
      const blockElement = elements.find(element => element.dataset.placeId === placeId);
      if (!blockElement) return;

      const observer = new IntersectionObserver(
        (entries) => {
          if (!active) return;
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              if (!starts.has(placeId)) starts.set(placeId, Date.now());
            } else {
              const startTime = starts.get(placeId);
              if (startTime !== undefined) {
                const dwellMs = Date.now() - startTime;
                if (dwellMs > 500) {
                  logActionHelper(rankingId, 'block_dwell', placeId, dwellMs, index + 1);
                }
                starts.delete(placeId);
              }
            }
          });
        },
        { threshold: 0.5 }
      );

      observer.observe(blockElement);
      observers.push(observer);
    });

    return () => {
      active = false;
      observers.forEach(observer => observer.disconnect());
      starts.clear();
    };
  }, [filteredBlocks, blocksData?.rankingId, lastSnapshotId, user?.userId, token]);

  return (
    <div className="mx-auto max-w-7xl px-3 py-4 sm:px-5" data-testid="strategy-page">
      {/* Greeting/Holiday Banner */}
      <GreetingBanner holiday={strategyData?.strategy?.holiday} />

      {preparationPhase && <StrategyPreparationStatus phase={preparationPhase} progress={strategyProgress} messages={loadingMessages}
        checkingSession={checkingSession} />}

      {completedForCurrentSource && waitingForBriefing && !runSetup.loading && !isUpdating &&
        <Button variant="outline" className="mb-3 min-h-11" disabled={runSetup.saving || runSetup.starting}
          onClick={() => void runSetup.reload()}>Check again</Button>}

      <section className="mb-5 space-y-3" aria-labelledby="strategy-heading">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <h1 id="strategy-heading" className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Navigation aria-hidden="true" className="size-5 text-blue-700 dark:text-blue-300" />
            <span><span className="max-[359px]:sr-only">Current </span>Strategy</span>
          </h1>
          <div className="flex items-center gap-1">
            <Button onClick={() => void refreshStrategy()} disabled={strategyActionDisabled} variant={immediateStrategy ? 'outline' : 'default'}
              aria-label={strategyActionLabel} data-testid="button-start-strategy" data-ready={strategyActionReady}
              className={`min-h-11 gap-2 rounded-xl px-3 ${immediateStrategy ? '' : 'bg-blue-700 text-white hover:bg-blue-800'}`}>
              <RefreshCw aria-hidden="true" className={`size-4 ${runSetup.starting ? 'motion-safe:animate-spin' : ''}`} />
              <span className="min-[420px]:hidden">{strategyActionLabel.replace(' Strategy', '')}</span>
              <span className="hidden min-[420px]:inline">{strategyActionLabel}</span>
            </Button>
          </div>
        </div>
        {runSetup.error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
          <span>{runSetup.error}</span>
          {!readyContextId && canRetrySetupRead && <Button variant="outline" className="min-h-11 text-foreground" onClick={() => void runSetup.reload()}>Retry setup</Button>}
        </div>}
        {readyContextId && needsSetupReview && <p className="text-sm text-muted-foreground">{runSetup.saveUnconfirmed
          ? 'Confirm your last save before starting.' : runSetup.unsavedEditors?.length
            ? 'Save or review your unsaved changes before starting.' : 'Complete the required settings to start.'}</p>}
        {!preparingContext && !briefingHeld && !runSetup.error && locationContext.locationError?.code.startsWith('briefing_') &&
          <p role="status" className="text-sm text-muted-foreground">{locationContext.locationError.message}</p>}

        {immediateStrategy ? (
          <Card className="overflow-hidden rounded-2xl border-blue-200 bg-card shadow-sm dark:border-blue-900" data-testid="immediate-strategy-card">
            <CardContent className="space-y-3 p-4 sm:p-5">
              <div className="-my-2 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-blue-800 dark:text-blue-300">
                  {contextChanged || isUpdating ? 'Last saved Strategy' : 'Where to go now'}
                </h2>
                <Button variant="ghost" size="icon" className="size-11 rounded-full text-blue-700 dark:text-blue-300"
                  onClick={() => setStrategyFeedbackOpen(true)} aria-label="Give feedback on Strategy" title="Give feedback"
                  data-testid="button-strategy-feedback-static">
                  <MessageSquare aria-hidden="true" className="size-4" />
                </Button>
              </div>
              <StrategyText text={immediateStrategy} className="leading-relaxed text-foreground" />
              <StrategySourceTime updatedAt={strategyData?.strategyUpdatedAt} snapshotCreatedAt={strategyData?.snapshotCreatedAt}
                timezone={_snapshotData?.timezone ?? (contextChanged ? null : locationContext.timeZone)} />
            </CardContent>
          </Card>
        ) : briefingHeld ? (
          <Card data-testid="strategy-briefing-held-card">
            <CardContent className="p-4 text-sm">
              <p className="font-semibold">Strategy is waiting for Briefing</p>
              <p className="mt-1 text-muted-foreground">{briefingData?.generationError || strategyError || 'Briefing completion has not been confirmed.'}</p>
            </CardContent>
          </Card>
        ) : savedAdvice ? (
          <Card className="rounded-2xl border-amber-300 bg-card shadow-sm dark:border-amber-800" data-testid="strategy-saved-advice">
            <CardContent className="space-y-3 p-4 sm:p-5">
              <h2 className="text-sm font-semibold">Last saved Strategy</h2>
              <StrategyText text={savedAdvice} className="leading-relaxed text-foreground" />
              <StrategySourceTime updatedAt={strategyData?.generatedAt} snapshotCreatedAt={strategyData?.snapshotCreatedAt}
                timezone={_snapshotData?.timezone ?? (contextChanged ? null : locationContext.timeZone)} />
              <p role="status" className="border-t pt-3 text-sm text-amber-900 dark:text-amber-200">Venue recommendations are unavailable. Try again later.</p>
            </CardContent>
          </Card>
        ) : replacementFailed ? (
          <Card className="border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100" data-testid="strategy-failed-card">
            <CardContent className="flex items-start gap-3 p-4 text-sm">
              <AlertCircle className="size-5 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-semibold">Strategy couldn’t finish</p>
                <p>{strategyError || 'Try again when ready.'}</p>
              </div>
            </CardContent>
          </Card>
        ) : null}
        {!immediateStrategy && !savedAdvice && previousStrategy && (
          <PreviousStrategyCard strategy={previousStrategy} waiting={!!runSetup.run && !replacementFailed} />
        )}
      </section>

      {previousBlocksData && previousBlocksData.blocks.length > 0 && (
        <Card className="mb-6" data-testid="previous-strategy-venues">
          <CardContent className="space-y-3 p-5">
            <h2 className="font-semibold">Previous Strategy venues</h2>
            <p className="text-sm text-muted-foreground">These venues stay visible until your new Strategy is ready.</p>
            <ul className="space-y-3">
              {previousBlocksData.blocks.map((venue, index) => <li key={`${venue.placeId ?? venue.name}:${index}`}>
                <p className="font-medium">{venue.name}</p>
                {venue.address && <p className="text-sm text-muted-foreground">{venue.address}</p>}
              </li>)}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Smart Blocks Section */}
      {(venueFeedback.error || undoError || !!venueFeedback.state?.dismissals.length) && (
        <div className="mb-4 rounded-lg border border-gray-200 p-3 space-y-2" aria-label="Saved venue choices">
          {(venueFeedback.error || undoError) && <p role="alert" className="text-sm text-red-700">{undoError || venueFeedback.error}</p>}
          {(venueFeedback.error || undoError) && <Button variant="outline" size="sm" onClick={() => { setUndoError(null); void venueFeedback.reload(); }}>Reload saved choices</Button>}
          {venueFeedback.state?.dismissals.map(dismissal => (
            <div key={dismissal.action_id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-words">{dismissal.venue_name} removed from this strategy.</span>
              <Button variant="outline" size="sm" disabled={venueFeedback.pending} aria-label={`Undo removal of ${dismissal.venue_name}`} onClick={async () => {
                setUndoError(null);
                try {
                  const receipt = await venueFeedback.submit({ action: 'restore', place_id: dismissal.place_id,
                    undo_action_id: dismissal.action_id, visible_place_ids: filteredBlocks.flatMap(block => block.placeId ? [block.placeId] : []) });
                  if (receipt) toast(receipt.blocks.some(block => block.placeId === dismissal.place_id)
                    ? { title: 'Venue restored', description: `${dismissal.venue_name} is back in this strategy.` }
                    : { title: 'Removal cleared', description: 'Your saved choices have changed. This venue is eligible again but is outside the current shortlist.' });
                } catch (error) { setUndoError(error instanceof Error ? error.message : 'Undo was not confirmed. Please retry.'); }
              }}>Undo</Button>
            </div>
          ))}
          {confirmedBlocks?.length === 0 && <p className="text-sm text-slate-600 dark:text-slate-300">No alternative is available in this strategy. Undo a removal to bring a venue back.</p>}
        </div>
      )}
      {filteredBlocks.length > 0 && (
        <div className="mb-6" id="blocks-section">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">High-Value Venues</h2>
            <span className="text-sm text-muted-foreground">{filteredBlocks.length} location{filteredBlocks.length === 1 ? '' : 's'}</span>
            {filteredOutCount > 0 && !confirmedBlocks && (
              <Badge variant="outline" data-testid="filter-badge" className="text-emerald-800 dark:text-emerald-300">Grades A &amp; B</Badge>
            )}
          </div>
          {blocksData?.metadata?.validation?.status && blocksData.metadata.validation.status !== 'ok' && (
            <p role="status" className="mb-3 text-sm text-amber-800 dark:text-amber-300">Check venue details before heading out.</p>
          )}

          {/* Bars Data Grid */}
          <BarsDataGrid blocks={filteredBlocks} />

          {/* Blocks List */}
          <div className="space-y-4 mt-4" data-testid="blocks-list">
            {filteredBlocks.map((block, index) => {
              const staging = normalizeCoordinates(block.stagingArea?.lat, block.stagingArea?.lng);
              const venue = normalizeCoordinates(block.coordinates?.lat, block.coordinates?.lng);
              const destination = venue && `${formatCoordinate(venue.lat)},${formatCoordinate(venue.lng)}`;
              let cardGradient = 'bg-white border-gray-200';
              if (index <= 1) {
                cardGradient = 'bg-gradient-to-br from-red-50 via-orange-50 to-amber-50 border-orange-300';
              } else if (index <= 3) {
                cardGradient = 'bg-gradient-to-br from-yellow-50 via-amber-50 to-orange-50 border-yellow-300';
              } else if (typeof block.estimatedDistanceMiles === 'number' && Number.isFinite(block.estimatedDistanceMiles) && block.estimatedDistanceMiles >= 0 && block.estimatedDistanceMiles <= 5) {
                cardGradient = 'bg-gradient-to-br from-blue-50 via-cyan-50 to-sky-50 border-blue-300';
              } else {
                cardGradient = 'bg-gradient-to-br from-purple-50 via-violet-50 to-fuchsia-50 border-purple-300';
              }

              return (
                <Card
                  key={block.placeId || `${block.name}-${block.coordinates.lat}-${block.coordinates.lng}`}
                  className={`border-2 text-slate-900 shadow-md hover:shadow-xl transition-all ${cardGradient}`}
                  data-testid={`block-${index}`}
                  data-block-index={index}
                  data-place-id={block.placeId}
                >
                  <CardContent className="p-4">
                    {/* Block Header */}
                    <div className="flex items-start justify-between mb-3">
                      <div className="flex items-start gap-2 flex-1">
                        <MapPin className="w-5 h-5 text-blue-600 mt-0.5" />
                        <div className="flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="font-semibold text-gray-900 text-base">{block.name}</h3>
                            {block.isOpen === true && (
                              <Badge className="bg-green-100 text-green-700 border-green-300 text-xs">Open</Badge>
                            )}
                            {block.isOpen === false && (
                              <Badge className="bg-red-100 text-red-700 border-red-300 text-xs">Closed</Badge>
                            )}
                            {block.hasEvent && block.eventBadge && (
                              <Badge className="bg-gradient-to-r from-pink-100 to-purple-200 text-purple-700 border-purple-300 text-xs font-normal">
                                <span className="text-xs">🎫 Event: {block.eventBadge}</span>
                              </Badge>
                            )}
                          </div>
                          {block.address && (
                            <p className="text-sm text-slate-600 mt-0.5">{block.address}</p>
                          )}
                        </div>
                      </div>
                      {block.demandLevel === 'high' && (
                        <Badge className="bg-red-100 text-red-700 border-0 text-xs px-2 py-0.5">high priority</Badge>
                      )}
                    </div>

                    {/* Metrics Row */}
                    <div className="grid grid-cols-[1.2fr_1fr_1fr] sm:grid-cols-3 gap-2 sm:gap-4 mb-3 [&>div]:min-w-0">
                      <div className="text-center break-words [&_div]:max-w-full">
                        {(() => {
                          const distance = block.estimatedDistanceMiles;
                          const isNearby = typeof distance === 'number' && Number.isFinite(distance) && distance >= 0 && distance <= 5;

                          if (index <= 1) {
                            return (
                              <div className="flex flex-col items-center">
                                <div className="text-2xl mb-1">🔥</div>
                                <div className="text-xs sm:text-sm font-bold text-orange-600">HIGH VALUE</div>
                                <div className="text-xs text-slate-600">Top ranked</div>
                              </div>
                            );
                          } else if (index <= 3) {
                            return (
                              <div className="flex flex-col items-center">
                                <div className="text-2xl mb-1">⭐</div>
                                <div className="text-xs sm:text-sm font-bold text-yellow-600">GOOD OPPORTUNITY</div>
                                <div className="text-xs text-slate-600">Recommended</div>
                              </div>
                            );
                          } else if (isNearby) {
                            return (
                              <div className="flex flex-col items-center">
                                <div className="text-2xl mb-1">📍</div>
                                <div className="text-xs sm:text-sm font-bold text-blue-600">NEARBY OPTION</div>
                                <div className="text-xs text-slate-600">Close proximity</div>
                              </div>
                            );
                          } else {
                            return (
                              <div className="flex flex-col items-center">
                                <div className="text-2xl mb-1">💡</div>
                                <div className="text-xs sm:text-sm font-bold text-purple-600">STRATEGIC</div>
                                <div className="text-xs text-slate-600">Consider timing</div>
                              </div>
                            );
                          }
                        })()}
                      </div>
                      <div className="text-center">
                        <div className="text-2xl font-bold text-gray-700">
                          {typeof block.estimatedDistanceMiles === 'number' && Number.isFinite(block.estimatedDistanceMiles) && block.estimatedDistanceMiles >= 0
                            ? `${block.estimatedDistanceMiles.toFixed(1)} mi` : 'Distance unavailable'}
                          {block.distanceSource === "haversine_fallback" && (
                            <span className="ml-2 text-xs uppercase tracking-wide text-slate-600">est.</span>
                          )}
                        </div>
                        <div className="text-xs text-slate-600">
                          {typeof block.driveTimeMinutes === 'number' && Number.isFinite(block.driveTimeMinutes) && block.driveTimeMinutes >= 0
                            ? `est drive time ${Math.round(block.driveTimeMinutes)} min` : 'Drive time unavailable'}
                        </div>
                      </div>
                      <div className="text-center">
                        <div className="text-2xl font-bold text-purple-600">
                          {typeof block.surge === 'number' && Number.isFinite(block.surge) && block.surge > 0 ? `${block.surge}x` : 'Surge unavailable'}
                        </div>
                        <div className="text-xs text-slate-600">Surge</div>
                      </div>
                    </div>

                    {/* Not Worth It Ribbon */}
                    {block.notWorth && (
                      <div className="bg-red-50 border border-red-300 rounded-lg px-3 py-2 mb-3" data-testid="not-worth-ribbon">
                        <div className="flex items-center gap-2">
                          <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />
                          <p className="text-sm font-semibold text-red-900">
                            Not worth it ({block.valuePerMin?.toFixed(2)}/min)
                          </p>
                        </div>
                      </div>
                    )}

                    {/* AI Badge */}
                    <div className="flex items-center gap-2 mb-3">
                      <Badge variant="outline" className="text-xs border-purple-300 text-purple-700">
                        🤖 AI Generated
                      </Badge>
                      <span className="text-xs text-slate-600">Live recommendation</span>
                    </div>

                    {/* Business Hours */}
                    {block.businessHours && (
                      <div className="flex items-center gap-2 mb-3 text-sm">
                        <Clock className="w-4 h-4 text-blue-600" />
                        <span className="text-gray-700">{block.businessHours}</span>
                      </div>
                    )}

                    {/* Closed Venue Reasoning */}
                    {/* 2026-01-10: D-023 - Use camelCase closedVenueReasoning to match types */}
                    {!block.isOpen && block.closedVenueReasoning && (
                      <div className="bg-amber-50 border border-amber-300 rounded-lg p-3 mb-3">
                        <div className="flex items-start gap-2">
                          <AlertCircle className="w-4 h-4 text-amber-600 mt-0.5 flex-shrink-0" />
                          <div>
                            <h4 className="text-sm font-semibold text-amber-900 mb-1">Why Go When Closed?</h4>
                            <p className="text-sm text-amber-800">{block.closedVenueReasoning}</p>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Staging Area
                        2026-04-14: Issue Z — Defensive field checks. Server may send full object
                        { type, name, address, walkTime, parkingTip, lat, lng } or string-normalized
                        { parkingTip: "..." } only. Each sub-field renders conditionally. */}
                    {block.stagingArea && (
                      <div className="bg-gray-50 rounded-lg p-3 mb-3">
                        <div className="flex items-center justify-between gap-2 mb-2">
                          <div className="flex items-center gap-2">
                            <MapPin className="w-4 h-4 text-gray-600" />
                            <h4 className="text-sm font-semibold text-gray-900">Staging Area</h4>
                            {block.stagingArea.type && (
                              <Badge className="bg-yellow-400 text-yellow-900 border-0 text-xs px-2 py-0">
                                {block.stagingArea.type}
                              </Badge>
                            )}
                          </div>
                          {staging && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="border-blue-400 bg-white text-blue-700 hover:bg-blue-50 hover:text-blue-800"
                              onClick={() => {
                                const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${formatCoordinate(staging.lat)},${formatCoordinate(staging.lng)}`;
                                window.open(mapsUrl, '_blank');
                              }}
                              data-testid="button-navigate-staging"
                            >
                              <Navigation className="w-4 h-4 mr-1" />
                              Navigate
                            </Button>
                          )}
                        </div>
                        <div className="ml-6 space-y-1">
                          {block.stagingArea.name && (
                            <p className="text-sm font-medium text-gray-900">{block.stagingArea.name}</p>
                          )}
                          {block.stagingArea.address && (
                            <p className="text-xs text-gray-600">{block.stagingArea.address}</p>
                          )}
                          {block.stagingArea.walkTime && (
                            <div className="flex items-center gap-1 mt-2">
                              <Clock className="w-3 h-3 text-slate-600" />
                              <p className="text-xs text-gray-600">{block.stagingArea.walkTime}</p>
                            </div>
                          )}
                          {block.stagingArea.parkingTip && (
                            <p className="text-xs text-slate-600 italic">{block.stagingArea.parkingTip}</p>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Pro Tips */}
                    {block.proTips && block.proTips.length > 0 && (
                      <div className="mb-4">
                        <h4 className="text-sm font-semibold text-gray-900 mb-2">Pro Tips:</h4>
                        <ul className="space-y-1 ml-1">
                          {block.proTips.map((tip: string, tipIndex: number) => {
                            const patterns = [
                              { regex: /^Pickup zone:/i, label: 'Pickup Zone:' },
                              { regex: /^Routing:/i, label: 'Routing:' },
                              { regex: /^Positioning:/i, label: 'Positioning:' },
                            ];

                            let formattedTip = tip;
                            let label = '';

                            for (const pattern of patterns) {
                              const match = tip.match(pattern.regex);
                              if (match) {
                                label = pattern.label;
                                formattedTip = tip.replace(match[0], '').trim();
                                break;
                              }
                            }

                            return (
                              <li key={tipIndex} className="text-sm text-gray-600 flex items-start gap-2">
                                <span className="text-slate-600 mt-0.5">•</span>
                                <span>
                                  {label && <span className="font-semibold text-gray-900">{label} </span>}
                                  {formattedTip}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {/* Actions */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-gray-100">
                      <div className="flex items-center gap-3">
                        {/* 2026-04-14: Issue Y — Removed count display (block.up_count/down_count).
                            toApiBlock() does not emit count fields and the pipeline has no aggregation.
                            TODO: Add upCount/downCount to toApiBlock() when feedback aggregation is implemented. */}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-green-600 hover:text-green-700 hover:bg-green-50"
                          onClick={() => setFeedbackModal({ isOpen: true, sentiment: 'up', block, blockIndex: index })}
                          aria-label={`Recommend ${block.name}`}
                          disabled={!block.placeId || venueFeedback.pending}
                          data-testid={`button-thumbs-up-${index}`}
                        >
                          <ThumbsUp className="w-4 h-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-600 hover:text-red-700 hover:bg-red-50"
                          onClick={() => setFeedbackModal({ isOpen: true, sentiment: 'down', block, blockIndex: index })}
                          aria-label={`Remove ${block.name} from this strategy`}
                          disabled={!block.placeId || venueFeedback.pending}
                          data-testid={`button-thumbs-down-${index}`}
                        >
                          <ThumbsDown className="w-4 h-4" />
                        </Button>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          className="bg-blue-600 hover:bg-blue-700 text-white"
                          disabled={!destination}
                          onClick={() => {
                            const blockId = block.placeId;
                            logAction('navigate_google_maps', blockId, undefined, index + 1);
                            window.open(`https://www.google.com/maps/dir/?api=1&destination=${destination}`, '_blank');
                          }}
                          data-testid={`button-navigate-maps-${index}`}
                        >
                          <Navigation className="w-4 h-4 mr-1" />
                          Maps
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="border-gray-300"
                          disabled={!destination}
                          onClick={() => {
                            const blockId = block.placeId;
                            logAction('navigate_apple_maps', blockId, undefined, index + 1);
                            window.open(`https://maps.apple.com/?daddr=${destination}`, '_blank');
                          }}
                          data-testid={`button-navigate-apple-${index}`}
                        >
                          <MapPin className="w-4 h-4 mr-1" />
                          Apple
                        </Button>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </div>
      )}

      {/* Error State */}
      {blocksError && !isBlocksLoading && (
        <Card className="p-8 border-red-200" data-testid="error-state">
          <div className="flex flex-col items-center justify-center text-center">
            <AlertCircle className="w-8 h-8 text-red-600 mb-4" />
            <p className="text-foreground font-semibold mb-2">Failed to Load Blocks</p>
            <p className="text-slate-600 dark:text-slate-300 text-sm mb-4">
              {blocksError instanceof Error ? blocksError.message : 'Unable to connect to AI engine'}
            </p>
            <Button onClick={() => refetchBlocks()} variant="outline">
              <RefreshCw className="w-4 h-4 mr-2" />
              Try Again
            </Button>
          </div>
        </Card>
      )}

      {/* 2026-04-26: render the map as soon as coords land — StrategyMap paints
          the driver-position marker first, then bars/events/venues layer in
          as each data source resolves (progressive enhancement). The earlier
          version of this conditional also gated on lastSnapshotId, which
          forced a blank map until the snapshot existed — broke the
          "watch data land" UX Melody specifically wants. snapshotId is
          coerced from `string | null` to `string | undefined` to satisfy
          StrategyMap's optional-prop type without holding the whole render. */}
      {(coords || previousMap) && (
        <div data-testid="strategy-embedded-map" className="my-4">
          {previousMap && <p className="mb-2 text-sm text-muted-foreground">Previous Strategy map — shown until the new Strategy is ready.</p>}
          <StrategyMap
            driverLat={previousMap?.props.driverLat ?? _snapshotData?.lat ?? coords!.latitude}
            driverLng={previousMap?.props.driverLng ?? _snapshotData?.lng ?? coords!.longitude}
            venues={previousMap?.props.venues ?? mapVenues}
            bars={previousMap?.props.bars ?? filteredBars}
            events={previousMap?.props.events ?? mapEvents}
            incidents={previousMap?.props.incidents ?? trafficIncidents}
            snapshotId={previousMap?.sourceSnapshotId ?? lastSnapshotId ?? undefined}
            timezone={previousMap?.props.timezone ?? _snapshotData?.timezone ?? timezone ?? undefined}
            isLoading={isBlocksLoading}
          />
        </div>
      )}

      {/* Smart Blocks Pipeline Status */}
      {coords && (
        <div className="mb-6">
          <SmartBlocksStatus
            // 2026-01-10: D-022 - Server sends 'ok' or 'pending_blocks', not 'complete'
            strategyReady={strategyData?.status === 'ok' || strategyData?.status === 'pending_blocks'}
            isStrategyFetching={isStrategyFetching}
            hasBlocks={blocks.length > 0}
            isBlocksLoading={isBlocksLoading || !!blocksData?.isBlocksGenerating}
            blocksError={blocksError as Error | null}
            timeElapsedMs={strategyData?.timeElapsedMs}
            snapshotId={lastSnapshotId}
            enrichmentProgress={enrichmentProgress}
            enrichmentPhase={enrichmentPhase}
            pipelinePhase={pipelinePhase}
          />
        </div>
      )}

      {/* Feedback Modals */}
      <FeedbackModal
        isOpen={feedbackModal.isOpen}
        onClose={() => setFeedbackModal({ isOpen: false, sentiment: null, block: null, blockIndex: null })}
        initialSentiment={feedbackModal.sentiment}
        venueName={feedbackModal.block?.name}
        placeId={feedbackModal.block?.placeId}
        snapshotId={lastSnapshotId || undefined}
        rankingId={blocksData?.rankingId}
        // 2026-09-11: userId prop dropped — it read the never-written legacy localStorage key
        // ('default' for everyone) and the feedback routes use req.auth.userId only.
        onVenueSubmit={(sentiment, comment) => venueFeedback.submit({
          action: sentiment === 'down' ? 'dismiss' : 'upvote', place_id: feedbackModal.block?.placeId || '', comment,
          visible_place_ids: filteredBlocks.flatMap(block => block.placeId ? [block.placeId] : []),
        })}
        onVenueReload={venueFeedback.reload}
      />

      <FeedbackModal
        isOpen={strategyFeedbackOpen}
        onClose={() => setStrategyFeedbackOpen(false)}
        initialSentiment={null}
        snapshotId={lastSnapshotId || undefined}
        isAppFeedback={true}
      />
    </div>
  );
}
