// Diagnostic lifecycle records, not a durable ingestion receipt or an offer ledger.
import { createHash, randomUUID } from 'node:crypto';
import { canonicalOfferProduct } from '../../../shared/driver-services.js';

export const OFFER_AUDIT_MARKER = 'OFFER_ANALYZER_AUDIT ';
export const OFFER_AUDIT_EVENTS = new Set([
  'received', 'identity', 'dedup_replay', 'dedup_retry', 'dedup_error',
  'result', 'skipped', 'committed', 'storage_duplicate', 'store_failed', 'error',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{32,64}$/;
const REASONS = new Set([
  'missing_payload', 'invalid_coordinates', 'rules_unavailable', 'unrenderable_verdict',
  'anonymous_share', 'no_data', 'timezone_unavailable', 'analysis_error', 'storage_error',
  'accept', 'accept_fallback', 'floor', 'min_floor', 'pickup', 'time_limit', 'too_far',
  'rating', 'low', 'share', 'service_unknown', 'service_disabled', 'judgment',
  'judgment_conflict', 'judgment_unavailable', 'product_conflict', 'extraction_conflict',
  'implausible_parse', 'delivery_accept', 'delivery_too_far', 'delivery_low_mi',
  'delivery_low_hr', 'delivery_off',
  'phase1_timeout', 'incomplete_ride', 'carplay', 'gallery', 'not_offer',
  'ambiguous_capture', 'payload_too_large',
]);
const INSTANCE_ID = randomUUID();
const PRESENTATIONS = ['reserve', 'exclusive', 'match', 'trip_radar'];
const oneOf = (value, values) => values.includes(value) ? value : null;
const identifier = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
const hash = value => typeof value === 'string' && HASH.test(value) ? value : null;
const integer = value => Number.isSafeInteger(value) && value >= 0 && value <= 86_400_000 ? value : null;

/** Conservative OCR hints, separate from product/service identity and decisions. */
export function observedOfferLabels(text) {
  try {
    if (typeof text !== 'string' || text.length > 100_000) return [];
    const lines = text.slice(0, 32_768).split(/\r?\n/).slice(0, 80).map(line => line
      .replace(/^\s*(?:--\s*)?\[(?:\d+|[A-Za-z][A-Za-z0-9_ -]{0,31})\]\s*:\s*/, '').trim());
    const capture = lines.join('\n');
    // Currency is a shape cue only, including OCR with missing decimals. No amount
    // is extracted or endorsed, and malformed money still reaches existing gates.
    if (!/\$\s*\d{1,5}(?:[.,]\d{1,2})?\b/.test(capture) || !/\b\d+(?:[.,]\d+)?\s*(?:mins?|minutes?|mi|miles?|km)\b/i.test(capture)) return [];
    const headers = lines.map(line => {
      const base = line.replace(/\s+(?:Reserve|Exclusive)$/i, '');
      return line.length <= 80 && Boolean(canonicalOfferProduct(base));
    });
    if (!headers.some(Boolean)) return [];
    const labels = new Set();
    lines.forEach((line, index) => {
      const nearHeader = headers[index] || headers[index - 1] || headers[index + 1];
      if (nearHeader && /^(?:.+\s+)?Reserve$/i.test(line) && (headers[index] || /^Reserve$/i.test(line))) labels.add('reserve');
      if (nearHeader && /^(?:.+\s+)?Exclusive$/i.test(line) && (headers[index] || /^Exclusive$/i.test(line))) labels.add('exclusive');
      if (/^Match$/i.test(line)) labels.add('match');
      if (/^Trip Radar$/i.test(line)) labels.add('trip_radar');
    });
    return PRESENTATIONS.filter(label => labels.has(label));
  } catch { return []; }
}

/** Explicit projection only: never serialize request bodies, model text or errors. */
export function auditFields(fields = {}) {
  const product = typeof fields.product_type === 'string' && fields.product_type.length <= 80
    ? canonicalOfferProduct(fields.product_type) : null;
  return {
    owner_hash: hash(fields.owner_hash),
    request_hash: hash(fields.request_hash),
    input_mode: oneOf(fields.input_mode, ['text', 'vision', 'mixed']),
    decision: oneOf(fields.decision, ['ACCEPT', 'REJECT', 'NO DATA']),
    reason_kind: REASONS.has(fields.reason_kind) ? fields.reason_kind : null,
    platform: oneOf(fields.platform, ['uber', 'lyft']),
    product_type: product,
    // The parser defaults missing input to ride. Require an observed product label.
    offer_kind: product ? oneOf(fields.offer_kind, ['ride', 'delivery']) : null,
    phase1_authoritative: typeof fields.phase1_authoritative === 'boolean' ? fields.phase1_authoritative : null,
    http_status: [200, 400, 413, 500].includes(fields.http_status) ? fields.http_status : null,
    duplicate_age_ms: integer(fields.duplicate_age_ms),
    offer_id: identifier(fields.offer_id),
    duplicate_of: identifier(fields.duplicate_of),
    presentation_hints: Array.isArray(fields.presentation_hints)
      ? PRESENTATIONS.filter(label => fields.presentation_hints.includes(label)) : [],
  };
}

/** All diagnostic operations fail closed without changing the request's behavior. */
export function createOfferAttemptAudit({ write, now = Date.now, requestId, instanceId = INSTANCE_ID } = {}) {
  let context = {};
  let sequence = 0;
  let startedAt;
  let request;
  try {
    request = identifier(requestId ?? randomUUID());
    startedAt = now();
  } catch { /* A diagnostic failure must not interrupt analysis. */ }
  return {
    set(fields) {
      try { context = auditFields({ ...context, ...fields }); } catch { /* Preserve prior safe context. */ }
    },
    owner(userId) {
      try {
        if (identifier(userId)) context.owner_hash = createHash('sha256').update(`offer-audit-owner:${userId.toLowerCase()}`).digest('hex');
      } catch { /* Unknown ownership stays unknown. */ }
    },
    observeText(text) {
      try { context.presentation_hints = observedOfferLabels(text); } catch { /* Preserve safe context. */ }
    },
    record(event, fields = {}) {
      try {
        if (!request || !identifier(instanceId) || !OFFER_AUDIT_EVENTS.has(event)) return;
        const at = now();
        const record = {
          schema_version: 1, instance_id: instanceId, request_id: request,
          sequence: ++sequence, event, at: new Date(at).toISOString(),
          elapsed_ms: integer(Math.max(0, at - startedAt)),
          ...auditFields({ ...context, ...fields }),
        };
        write?.(`${OFFER_AUDIT_MARKER}${JSON.stringify(record)}`);
      } catch { /* No logging fallback: it could expose the rejected input. */ }
    },
  };
}

/** Accept the workflow logger's pretty or JSON envelope; do not echo rejected lines. */
export function parseOfferAuditLine(line) {
  try {
    if (typeof line !== 'string' || line.length > 65_536) return null;
    let text = line.trim();
    if (text.startsWith('{')) {
      const outer = JSON.parse(text);
      text = typeof outer.message === 'string' ? outer.message : typeof outer.msg === 'string' ? outer.msg : '';
    }
    const start = text.indexOf(OFFER_AUDIT_MARKER);
    if (start < 0) return null;
    const row = JSON.parse(text.slice(start + OFFER_AUDIT_MARKER.length));
    if (row.schema_version !== 1 || !identifier(row.instance_id) || !identifier(row.request_id)
      || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || !OFFER_AUDIT_EVENTS.has(row.event)
      || typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at))) return null;
    return {
      schema_version: 1, instance_id: row.instance_id, request_id: row.request_id,
      sequence: row.sequence, event: row.event, at: new Date(row.at).toISOString(),
      elapsed_ms: integer(row.elapsed_ms), ...auditFields(row),
    };
  } catch { return null; }
}
