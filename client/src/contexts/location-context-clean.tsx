import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from './auth-context';
import { useRunSetup } from './run-setup-context';
import { API_ROUTES } from '@/constants/apiRoutes';
import { normalizeCoordinates } from '@shared/coordinates.js';
import { freshPosition, LocationAccuracyError, locationBlockedByPage, withSnapshotDeadline } from '@/lib/location/fresh-position';
import { withRequestDeadline } from '@/lib/request-deadline';
import { handleRequestAuthFailure } from '@/lib/session-auth';
import { hasPreparedBriefing } from '@/lib/strategy-readiness';

interface LocationContextType {
  currentCoords: { latitude: number; longitude: number } | null;
  currentLocationString: string;
  city: string | null;
  state: string | null;
  timeZone: string | null;
  isUpdating: boolean;
  lastUpdated: string | null;
  refreshGPS: () => Promise<string | null>;
  overrideCoords: { latitude: number; longitude: number; city?: string } | null;
  weather: { temp: number; conditions: string; description?: string } | null;
  airQuality: { aqi: number; category: string } | null;
  isLocationResolved: boolean;
  isLoading: boolean;
  setOverrideCoords: (coords: { latitude: number; longitude: number; city?: string } | null) => void;
  lastSnapshotId: string | null;
  runId: string | null;
  locationRequested?: boolean;
  contextReady?: boolean;
  collectionId?: string | null;
  gpsDetected?: boolean;
  checkingSession?: boolean;
  confirmCompletedBriefing?: (snapshotId: string) => void;
  locationError?: { code: string; message: string } | null;
}
export const LocationContext = createContext<LocationContextType | null>(null);
export function useLocation() {
  const context = useContext(LocationContext);
  if (!context) throw new Error('useLocation must be used within LocationProvider');
  return context;
}
const emptyLocation = {
  currentCoords: null, currentLocationString: 'Getting location…', city: null, state: null, timeZone: null,
  isUpdating: false, lastUpdated: null, overrideCoords: null, weather: null, airQuality: null,
  isLocationResolved: false, isLoading: false, lastSnapshotId: null, locationError: null,
};
type LocationData = Omit<LocationContextType, 'refreshGPS' | 'setOverrideCoords' | 'runId'>;

// Restore the server-owned context for a live session. Only first-session GPS
// and an explicit header refresh collect new context; focus/navigation never do.
export function LocationProvider({ children }: { children: React.ReactNode }) {
  const { user, token, isAuthenticated, sessionId } = useAuth();
  const setup = useRunSetup();
  const scope = useMemo(() => token && user?.userId && isAuthenticated
    ? { token, ownerId: user.userId, sessionId: sessionId ?? null } : null,
    [token, user?.userId, isAuthenticated, sessionId]);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const collection = useRef<AbortController | null>(null);
  const briefingWait = useRef<{ controller: AbortController; snapshotId: string; complete: () => void } | null>(null);
  const initialized = useRef<typeof scope>(null);
  const restoredContext = useRef<{ scope: typeof scope; fingerprint: string } | null>(null);
  const attemptedSetup = useRef<{ scope: typeof scope; sourceId: string } | null>(null);
  const deniedPermission = useRef<typeof scope>(null);
  const [saved, setSaved] = useState<{ scope: typeof scope; data: LocationData }>({ scope: null, data: emptyLocation });
  const [requestedScope, setRequestedScope] = useState<typeof scope>(null);
  const [ready, setReady] = useState<{ scope: typeof scope; value: boolean }>({ scope: null, value: false });
  const [capture, setCapture] = useState<{ scope: typeof scope; id: string | null }>({ scope: null, id: null });
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const data = saved.scope === scope ? saved.data : emptyLocation;

  const confirmedLocation = useCallback((resolved: any, readOnly = false): LocationData => {
    if (!scope || resolved.user_id !== scope.ownerId ||
        (scope.sessionId && resolved.sessionId !== scope.sessionId)) {
      throw new Error('Saved location did not confirm this session.');
    }
    const coords = normalizeCoordinates(resolved.lat, resolved.lng);
    const observedAt = typeof resolved.gps_timestamp === 'number' && resolved.gps_timestamp > 0
      ? new Date(resolved.gps_timestamp) : null;
    if (!coords || !resolved.snapshot_id || !resolved.city ||
        (!readOnly && !resolved.timeZone) || (!readOnly && (resolved.status !== 'ok' || resolved.ready !== true || !observedAt || !Number.isFinite(observedAt.getTime()) || !resolved.formattedAddress ||
        !Number.isFinite(resolved.weather?.tempF) || typeof resolved.weather?.conditions !== 'string' ||
        !Number.isFinite(resolved.air?.aqi) || typeof resolved.air?.category !== 'string'))) {
      throw new Error('Saved location, weather or air quality is incomplete.');
    }
    let timeZone: string | null = typeof resolved.timeZone === 'string' && resolved.timeZone ? resolved.timeZone : null;
    if (timeZone) {
      try { new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date()); }
      catch { timeZone = null; }
    }
    if (!readOnly && !timeZone) throw new Error('Your saved location has no verified timezone.');
    return { ...emptyLocation, currentCoords: { latitude: coords.lat, longitude: coords.lng },
      currentLocationString: resolved.formattedAddress || [resolved.city, resolved.state].filter(Boolean).join(', '), city: resolved.city, state: resolved.state,
      timeZone, lastUpdated: observedAt && Number.isFinite(observedAt.getTime()) ? observedAt.toISOString() : null,
      lastSnapshotId: resolved.sourceSnapshotId || resolved.snapshot_id,
      isLocationResolved: true, weather: Number.isFinite(resolved.weather?.tempF) && typeof resolved.weather?.conditions === 'string'
        ? { temp: resolved.weather.tempF, conditions: resolved.weather.conditions } : null,
      airQuality: Number.isFinite(resolved.air?.aqi) && typeof resolved.air?.category === 'string'
        ? { aqi: resolved.air.aqi, category: resolved.air.category } : null };
  }, [scope]);

  // A complete aggregate can arrive while the preparation response is lost
  // in transit. Release only the matching wait. The same canonical setup
  // read below still has to confirm this owner, session and prepared source.
  const confirmCompletedBriefing = useCallback((snapshotId: string) => {
    const wait = briefingWait.current;
    if (scope && scopeRef.current === scope && wait?.snapshotId === snapshotId &&
        wait.controller === collection.current && !wait.controller.signal.aborted) wait.complete();
  }, [scope]);
  const prepareBriefing = useCallback(async (snapshotId: string, controller: AbortController) => {
    if (!scope) return;
    const transport = new AbortController();
    const cancel = () => transport.abort();
    controller.signal.addEventListener('abort', cancel, { once: true });
    const completed = new Promise<void>(resolve => {
      briefingWait.current = { controller, snapshotId, complete: resolve };
    });
    try {
      const response = withRequestDeadline(transport.signal, 5 * 60_000,
        'Briefing is taking too long. Check Briefing for updates.', async signal => {
          const result = await fetch(API_ROUTES.LOCATION.NEWS_BRIEFING, {
            method: 'POST', headers: { Authorization: 'Bearer ' + scope.token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ snapshotId }), signal,
          });
          if (signal.aborted || scopeRef.current !== scope || collection.current !== controller) return;
          if (handleRequestAuthFailure(result.status, scope.token)) throw new Error('Your session ended. Sign in again to continue.');
          const body = await result.json();
          if (!result.ok || body.success !== true || body.complete !== true) {
            throw new Error(body.message || 'Briefing could not finish. Retry when you’re ready.');
          }
        });
      await Promise.race([response, completed]);
    } finally {
      if (briefingWait.current?.controller === controller) briefingWait.current = null;
      controller.signal.removeEventListener('abort', cancel);
      cancel();
    }
  }, [scope]);

  const refreshGPS = useCallback(async (): Promise<string | null> => {
    if (!scope || scopeRef.current !== scope) return null;
    collection.current?.abort();
    const controller = new AbortController();
    collection.current = controller;
    const captureId = crypto.randomUUID();
    const current = () => scopeRef.current === scope && collection.current === controller && !controller.signal.aborted;
    setRequestedScope(scope);
    const activeCapture = { scope, id: captureId };
    captureRef.current = activeCapture;
    setCapture(activeCapture);
    setReady({ scope, value: false });
    // Keep previously resolved context on screen during the explicit refresh.
    setSaved(previous => ({ scope, data: { ...(previous.scope === scope ? previous.data : emptyLocation),
      gpsDetected: false, isUpdating: true, isLoading: true, locationError: null } }));
    let gpsDetected = false;
    let snapshotSaved = false;
    let briefingFinished = false;
    try {
      const fix = await freshPosition(controller.signal);
      if (!current()) return null;
      gpsDetected = true;
      setSaved(previous => previous.scope === scope ? { scope, data: { ...previous.data, gpsDetected } } : previous);
      const receipt = await withSnapshotDeadline(controller.signal, async signal => {
        const response = await fetch(API_ROUTES.LOCATION.SNAPSHOT, {
          method: 'POST', headers: { Authorization: 'Bearer ' + scope.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ captureId, lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy,
            gps_timestamp: fix.timestamp, permission: 'granted' }), signal,
        });
        if (signal.aborted || !current()) return null;
        if (handleRequestAuthFailure(response.status, scope.token)) return null;
        return { response, resolved: await response.json() };
      });
      if (!current() || !receipt) return null;
      const { response, resolved } = receipt;
      if (!response.ok || resolved.snapshot_id !== captureId) throw new Error(resolved.message || 'Your fresh location could not be saved.');
      const confirmed = confirmedLocation(resolved);
      snapshotSaved = true;
      setSaved({ scope, data: { ...confirmed, isUpdating: true } });
      window.dispatchEvent(new CustomEvent('vecto-snapshot-saved', { detail: { snapshotId: captureId, reason: 'context' } }));
      await prepareBriefing(captureId, controller);
      briefingFinished = true;
      if (!current()) return null;
      // Confirm the same source in the canonical session before a header action
      // can admit Strategy. Failed readback leaves generation held.
      const canonical = await setupRef.current.reload();
      if (!current()) return null;
      if (!canonical || canonical.sessionId !== (scope.sessionId ?? resolved.sessionId) ||
          canonical.currentContextPending || !hasPreparedBriefing(canonical.currentSnapshot) ||
          canonical.currentSnapshot.user_id !== scope.ownerId || canonical.currentSnapshot.sessionId !== canonical.sessionId ||
          (canonical.currentSnapshot.snapshot_id !== captureId && canonical.currentSnapshot.sourceSnapshotId !== captureId)) {
        throw new Error('Refreshed context could not be confirmed. Review it before starting Strategy.');
      }
      setReady({ scope, value: true });
      setSaved({ scope, data: confirmed });
      return captureId;
    } catch (error) {
      if (!current()) return null;
      const code = locationBlockedByPage() ? 'location_blocked_by_page'
        : error instanceof LocationAccuracyError ? 'location_accuracy'
        : snapshotSaved && !briefingFinished ? 'briefing_preparation_failed' : 'context_preparation_failed';
      const message = error instanceof Error && error.name !== 'SyntaxError' && error.name !== 'TypeError'
        ? error.message : snapshotSaved ? 'Briefing could not be confirmed. Check your connection.'
        : gpsDetected ? 'Location details could not be saved. Check your connection.' : 'Fresh location is unavailable.';
      setSaved(previous => ({ scope, data: { ...(previous.scope === scope ? previous.data : emptyLocation),
        gpsDetected, isUpdating: false, isLoading: false, locationError: { code, message } } }));
      return null;
    } finally { if (collection.current === controller) collection.current = null; }
  }, [scope, confirmedLocation, prepareBriefing]);

  useEffect(() => {
    if (!scope || setup.loading || !setup.setup || (collection.current && !collection.current.signal.aborted)) return;
    const firstContext = initialized.current !== scope;
    const fingerprint = JSON.stringify([setup.setup.currentSnapshot ?? null, setup.setup.currentContextPending === true]);
    if (!firstContext && restoredContext.current?.scope === scope && restoredContext.current.fingerprint === fingerprint) return;
    initialized.current = scope;
    restoredContext.current = { scope, fingerprint };
    const snapshot = setup.setup.currentSnapshot;
    if (!snapshot) {
      setReady({ scope, value: false });
      if (setup.setup.currentContextPending) {
        setRequestedScope(scope);
        setSaved({ scope, data: { ...emptyLocation, currentLocationString: 'Previous refresh unfinished',
          locationError: { code: 'context_preparation_unfinished', message: 'Your previous refresh did not finish. Use Refresh when you’re ready to try again.' } } });
      } else if (firstContext && deniedPermission.current !== scope) void refreshGPS();
      else if (deniedPermission.current === scope) setRequestedScope(scope);
      else {
        setSaved(previous => ({ scope, data: { ...(previous.scope === scope ? previous.data : emptyLocation),
          locationError: { code: 'context_incomplete', message: 'Saved context is unavailable. Use Refresh when you’re ready.' } } }));
      }
      return;
    }
    // Reconcile changed canonical context with read-only data. Unchanged focus
    // reads preserve local holds; interrupted preparation stays a manual retry.
    try {
      const confirmed = confirmedLocation(snapshot, true);
      setSaved({ scope, data: confirmed });
      setRequestedScope(scope);
      const permissionDenied = deniedPermission.current === scope;
      const usable = !permissionDenied && !!confirmed.timeZone && !setup.setup.currentContextPending && hasPreparedBriefing(snapshot);
      setReady({ scope, value: usable });
      if (!usable) setSaved({ scope, data: { ...confirmed,
        locationError: permissionDenied
          ? locationBlockedByPage()
            ? { code: 'location_blocked_by_page', message: 'This page blocks location. Open the app in its own tab.' }
            : { code: 'location_permission_denied', message: 'Allow location for this site, then retry.' }
          : !confirmed.timeZone
          ? { code: 'context_incomplete', message: 'Saved location has no verified timezone. Use Refresh when you’re ready.' }
          : setup.setup.currentContextPending
          ? { code: 'context_preparation_unfinished', message: 'Your previous refresh did not finish. Use Refresh when you’re ready to try again.' }
          : !snapshot.ready
          ? { code: 'context_incomplete', message: 'Saved context is incomplete. Use Refresh when you’re ready.' }
          : snapshot.sourceExpired
          ? { code: 'context_expired', message: 'Saved conditions have expired. Refresh location for a current Briefing.' }
          : !snapshot.briefingFailed && snapshot.briefingStatus === 'pending'
          ? { code: 'briefing_pending', message: 'Briefing is still collecting data. Verified results appear as they arrive.' }
          : { code: 'briefing_incomplete', message: 'Briefing is incomplete. You can view the collected data or open Coach.' } } });
    } catch (error) {
      setRequestedScope(scope);
      setSaved({ scope, data: { ...emptyLocation, locationError: { code: 'saved_context_incomplete',
        message: error instanceof Error ? error.message : 'Saved context could not be restored.' } } });
    }
  }, [scope, setup.loading, setup.setup, refreshGPS, confirmedLocation, data.isUpdating]);

  useEffect(() => {
    if (!scope) return;
    let active = true;
    let permission: PermissionStatus | null = null;
    const holdContext = (code: string, message: string) => {
      if (!active || scopeRef.current !== scope) return;
      collection.current?.abort();
      collection.current = null;
      setReady({ scope, value: false });
      setSaved(previous => ({ scope, data: { ...(previous.scope === scope ? previous.data : emptyLocation),
        isUpdating: false, isLoading: false, locationError: { code, message } } }));
    };
    const revoked = () => {
      if (permission?.state === 'denied') {
        deniedPermission.current = scope;
        if (locationBlockedByPage()) holdContext('location_blocked_by_page', 'This page blocks location. Open the app in its own tab.');
        else holdContext('location_permission_denied', 'Allow location for this site, then retry.');
      } else if (deniedPermission.current === scope) deniedPermission.current = null;
    };
    const ownershipError = (event: Event) => {
      const failedId = (event as CustomEvent).detail?.snapshotId;
      const known = savedRef.current.scope === scope ? savedRef.current.data.lastSnapshotId : null;
      const pending = captureRef.current.scope === scope ? captureRef.current.id : null;
      const collecting = collection.current && !collection.current.signal.aborted;
      const currentId = collecting ? pending : known;
      if (failedId && failedId !== currentId) return;
      holdContext('snapshot_ownership_error', 'Saved context could not be verified for this session. Use Refresh when ready.');
    };
    const briefingFailed = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (!detail || detail.ownerId !== scope.ownerId || detail.sessionId !== scope.sessionId) return;
      const known = savedRef.current.scope === scope ? savedRef.current.data.lastSnapshotId : null;
      const pending = captureRef.current.scope === scope ? captureRef.current.id : null;
      const currentId = collection.current && !collection.current.signal.aborted ? pending : known;
      if (!detail.snapshotId || detail.snapshotId !== currentId) return;
      holdContext('briefing_failed', typeof detail.message === 'string' && detail.message.trim()
        ? detail.message : 'Briefing could not be completed. Please come back later.');
    };
    window.addEventListener('snapshot-ownership-error', ownershipError);
    window.addEventListener('vecto-briefing-failed', briefingFailed);
    if (navigator.permissions?.query) {
      void navigator.permissions.query({ name: 'geolocation' }).then(status => {
        if (!active || scopeRef.current !== scope) return;
        permission = status;
        permission.addEventListener('change', revoked);
        revoked();
      }).catch(() => { /* The GPS request remains authoritative where Permissions is unsupported. */ });
    }
    return () => {
      active = false;
      permission?.removeEventListener('change', revoked);
      window.removeEventListener('snapshot-ownership-error', ownershipError);
      window.removeEventListener('vecto-briefing-failed', briefingFailed);
    };
  }, [scope]);

  useEffect(() => {
    const canonical = setup.setup;
    const source = canonical?.currentSnapshot;
    if (!scope || !source || ready.scope !== scope || !ready.value || deniedPermission.current === scope ||
        data.isUpdating || data.locationError || !setup.canContinue || setup.error || setup.reviewOpen ||
        canonical.currentContextPending || !hasPreparedBriefing(source) ||
        source.snapshot_id !== data.lastSnapshotId || source.sourceSnapshotId !== source.snapshot_id ||
        canonical.currentRun?.sourceSnapshotId === source.snapshot_id || canonical.currentRun?.snapshotId === source.snapshot_id ||
        (attemptedSetup.current?.scope === scope && attemptedSetup.current.sourceId === source.snapshot_id)) return;
    attemptedSetup.current = { scope, sourceId: source.snapshot_id };
    void setup.continueWithSavedPreferences(source.snapshot_id, true);
  }, [scope, ready, data, setup]);

  useEffect(() => () => { collection.current?.abort(); }, [scope]);
  const setOverrideCoords = useCallback(() => {
    // Current GPS cannot be replaced with an unverified city or home address.
    setupRef.current.reviewSetup();
  }, []);
  const value = useMemo(() => ({ ...data, refreshGPS, setOverrideCoords, confirmCompletedBriefing,
    checkingSession: !setup.setup && setup.loading, runId: setup.run?.runId ?? null,
    locationRequested: !!scope && requestedScope === scope, contextReady: ready.scope === scope && ready.value,
    collectionId: capture.scope === scope ? capture.id : null }),
    [data, refreshGPS, setOverrideCoords, confirmCompletedBriefing, setup.setup, setup.loading, setup.run?.runId,
      scope, requestedScope, ready, capture]);
  return <LocationContext.Provider value={value}>{children}</LocationContext.Provider>;
}
