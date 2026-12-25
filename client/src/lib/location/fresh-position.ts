import { validateGpsFix } from '@shared/coordinates.js';
import { withRequestDeadline } from '@/lib/request-deadline';

type Fix = { lat: number; lng: number; accuracy: number; timestamp: number };
export class LocationAccuracyError extends Error {}
type LocationPolicy = { allowsFeature?: (feature: string) => boolean };
export function locationBlockedByPage() {
  const page = document as Document & { permissionsPolicy?: LocationPolicy; featurePolicy?: LocationPolicy };
  return (page.permissionsPolicy ?? page.featurePolicy)?.allowsFeature?.('geolocation') === false;
}

export function freshPosition(signal: AbortSignal): Promise<Fix> {
  return new Promise((resolve, reject) => {
    if (window.isSecureContext === false) { reject(new Error('Open the secure version of this page to use location.')); return; }
    if (locationBlockedByPage()) { reject(new Error('This page blocks location. Open the app in its own tab.')); return; }
    const gps = navigator.geolocation;
    if (!gps) { reject(new Error('This browser does not support precise location.')); return; }
    let settled = false;
    let watchId: number | undefined;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    let lastIssue = new Error('Precise location timed out. Retry when safely parked.');
    const finish = (error?: Error, fix?: Fix) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(recheck);
      signal.removeEventListener('abort', aborted);
      if (watchId !== undefined) gps.clearWatch(watchId);
      if (error) reject(error); else resolve(fix!);
    };
    const aborted = () => finish(new DOMException('Aborted', 'AbortError'));
    const deadline = Date.now() + 17_000;
    const timer = setTimeout(() => finish(lastIssue), 17_000);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) { aborted(); return; }

    // A device can first report an approximate or cached position while GPS
    // warms up. Refine only within this same attempt, never after a denial.
    const options = { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 };
    const denied = () => finish(new Error('Location permission was denied. Allow location for this site, then retry.'));
    const refine = () => {
      if (settled) return;
      if (!gps.watchPosition || !gps.clearWatch) { finish(lastIssue); return; }
      try {
        watchId = gps.watchPosition(check, error => {
          if (error.code === 1) denied();
          else if (error.code === 3) finish(lastIssue);
        }, options);
        if (settled) { gps.clearWatch(watchId); return; }
      } catch { finish(lastIssue); return; }
      // A stationary device may not emit a watch event after a stale, coarse
      // or temporarily unavailable reading. Retry once inside the same deadline.
      recheck = setTimeout(() => {
        const remaining = deadline - Date.now();
        if (settled || remaining <= 0) return;
        try {
          gps.getCurrentPosition(check, error => { if (error.code === 1) denied(); },
            { ...options, timeout: remaining });
        } catch { /* The watch can still provide a usable fix. */ }
      }, 4_000);
    };
    function check(position: GeolocationPosition) {
      if (settled) return;
      const fix = validateGpsFix({ latitude: position.coords.latitude, longitude: position.coords.longitude,
        accuracy: position.coords.accuracy, timestamp: position.timestamp });
      if (fix.ok === false) {
        lastIssue = fix.reason === 'accuracy' ? new LocationAccuracyError(fix.error) : new Error(fix.error);
        return;
      }
      finish(undefined, { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, timestamp: fix.timestamp });
    }
    try {
      gps.getCurrentPosition(position => {
        check(position);
        if (!settled) refine();
      }, error => {
        if (error.code === 1) denied();
        else if (error.code === 3) finish(lastIssue);
        else { lastIssue = new Error('A fresh precise location is unavailable. Retry when safely parked.'); refine(); }
      }, options);
    } catch { finish(new Error('Location is unavailable in this browser.')); }
  });
}

export function withSnapshotDeadline<T>(signal: AbortSignal, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return withRequestDeadline(signal, 30_000, 'Saving your location timed out. Use Refresh when you’re ready to try again.', request);
}
