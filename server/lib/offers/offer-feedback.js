import { formatPerMileForVoice } from './parse-offer-text.js';

// These are the cost of the whole offer, even for drivers who judge only
// active miles. Never promote a model's spoken or precomputed rate.
export function offerFeedback(result, sane) {
  const usable = sane && !result.product_conflict && !result.extraction_conflicts?.length
    && !result.duration_unknown && result.ride_miles !== 0 && result.ride_minutes !== 0
    && (result.decision !== 'NO DATA' || ['phase1_timeout', 'judgment_unavailable', 'service_unknown'].includes(result.reason_kind));
  const amount = n => usable && Number.isFinite(n) && n >= 0 ? n : null;
  const fields = {
    pickup_wait_minutes: amount(result.pickup_wait_minutes),
    total_minutes: amount(result.total_minutes),
    total_miles: amount(result.total_miles),
    per_minute: amount(result.per_minute),
    per_mile: amount(result.per_mile),
  };
  const minute = fields.per_minute;
  const mile = fields.per_mile;
  const minuteVoice = minute == null ? '' : formatPerMileForVoice(minute).replace(/per mile$/, 'per minute');
  const mileVoice = mile == null ? '' : formatPerMileForVoice(mile);
  const rates = [
    minute == null ? '' : `$${minute.toFixed(2)} per minute`,
    mile == null ? '' : `$${mile.toFixed(2)} per mile`,
  ].filter(Boolean).join(' · ');
  return { fields, rates, spoken: [minuteVoice, mileVoice].filter(Boolean).join(', ') };
}
