// One coordinate boundary for browser GPS, API input, persistence and cache keys.
// Preserve the sensor's supplied precision; six-decimal keys are a separate lookup format.
export const GPS_MAX_AGE_MS = 30_000;
export const GPS_MAX_ACCURACY_METERS = 100;

function coordinateNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  // URLSearchParams serializes tiny numeric GPS readings with an exponent.
  // Accept a complete finite decimal representation, never a numeric prefix.
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function normalizeCoordinates(latitude, longitude) {
  const lat = coordinateNumber(latitude);
  const lng = coordinateNumber(longitude);
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat: Object.is(lat, -0) ? 0 : lat, lng: Object.is(lng, -0) ? 0 : lng };
}

/** Text transport for a validated coordinate. Keep the full numeric value
 * while padding short decimals, including zero, to six fractional places. */
export function formatCoordinate(value) {
  if (!Number.isFinite(value) || Math.abs(value) > 180) throw new RangeError('Invalid coordinate');
  const sign = value < 0 ? '-' : '';
  // String(number) preserves the shortest round-trip value. Only very small
  // coordinates use exponential notation, e.g. 1.23e-7 becomes 0.000000123.
  const [mantissa, exponent] = String(Math.abs(value)).split('e-');
  const [whole, fraction = ''] = mantissa.split('.');
  if (exponent) return sign + '0.' + '0'.repeat(Number(exponent) - 1) + whole + fraction;
  return sign + whole + '.' + fraction.padEnd(6, '0');
}

/** Validate a browser position before it can start the location waterfall. */
export function validateGpsFix(fix, nowMs = Date.now()) {
  const coords = normalizeCoordinates(fix?.latitude, fix?.longitude);
  if (!coords) return { ok: false, error: 'Location coordinates are invalid. Retry precise location.' };
  if (typeof fix.accuracy !== 'number' || !Number.isFinite(fix.accuracy) || fix.accuracy <= 0) {
    return { ok: false, reason: 'accuracy', error: 'Your device didn’t report GPS accuracy.' };
  }
  if (fix.accuracy > GPS_MAX_ACCURACY_METERS) {
    return { ok: false, reason: 'accuracy',
      error: `GPS accuracy is ±${Math.ceil(fix.accuracy)} m. We need ${GPS_MAX_ACCURACY_METERS} m or better.` };
  }
  if (typeof fix.timestamp !== 'number' || !Number.isFinite(fix.timestamp) || !Number.isFinite(nowMs) || fix.timestamp > nowMs + 5_000 || nowMs - fix.timestamp > GPS_MAX_AGE_MS) {
    return { ok: false, error: 'This location fix is out of date. Retry for a fresh location.' };
  }
  return { ok: true, ...coords, accuracy: fix.accuracy, timestamp: fix.timestamp };
}
