// server/api/hooks/analyze-offer.js
// Real-time ride offer analysis endpoint for Siri Shortcuts / Mobile Automation
//
// 2026-02-28: TWO-PHASE ARCHITECTURE
//   Phase 1 (Sync): offer extraction + configured gates → text for the phone to speak
//   Phase 2 (Async):  registered deep analysis → rich reasoning saved to DB (fire-and-forget)
//
// Previous history:
// 2026-02-15: REWRITTEN for speed, location capture, and SSE notification.
// 2026-02-16: Added server-side OCR pre-parser, 6-decimal GPS, VISION MODE.
// 2026-02-17: Migrated to offer_intelligence table — structured columns replace JSONB blob.
//
// Auth: Explicitly public — Siri Shortcuts cannot send JWT tokens

import { Router } from 'express';
import crypto from 'node:crypto';
import multer from 'multer';
import { db } from '../../db/drizzle.js';
import { sql } from 'drizzle-orm';
import { offer_intelligence } from '../../../shared/schema.js';
import { callModel } from '../../lib/ai/adapters/index.js';
import { getRoleConfig } from '../../lib/ai/model-registry.js';
import { parseOfferText, formatPerMileForVoice } from '../../lib/offers/parse-offer-text.js';
import { normalizeOfferBody, normalizeShortcutSystem } from '../../lib/offers/normalize-offer-body.js';
import { downscaleOfferImage } from '../../lib/offers/downscale-offer-image.js';
import { classifyOfferCapture, selectPhoneCapture } from '../../lib/offers/capture-kind.js';
import { createPhase1Budget, Phase1Timeout } from '../../lib/offers/phase1-budget.js';
import { offerFeedback } from '../../lib/offers/offer-feedback.js';
import { offerServiceForProduct } from '../../../shared/driver-services.js';
import { parseModelJson } from '../../lib/offers/parse-model-json.js';
import { adjudicatePhase1, mergePhase1Extraction, normalizeOfferPlatform, normalizePhase1Model, offerNumber } from '../../lib/offers/phase1-decision.js';
// 2026-06-20: Unified rules engine — single source for the prompts AND the
// deterministic fallback (replaces the inline PHASE1_PROMPTS + JS ladder below).
// 2026-07-03 (todo #10): v3 — per-driver rules. classifyTier now comes from the
// engine (ruleset-aware comfort/xl split); buildPhase1VisionPrompt renders a
// multi-tier prompt for image-only requests (previously they were silently
// judged by standard-tier rules); buildPhase2Prompt replaces the hardcoded
// English ladder that used to live in this file and drift from Phase 1.
import {
  buildPhase1Prompt,
  buildPhase1VisionPrompt,
  buildPhase2Prompt,
  evaluateGeoRules,
  classifyTier,
  checkSanity,
  NOTICE_LABELS,
  DEFAULT_RULESET,
} from '../../lib/offers/rules-engine.js';
import { resolveRuleset } from '../../lib/offers/ruleset-store.js';
import { geocodeEventAddress } from '../../lib/events/pipeline/geocodeEvent.js';
// 2026-08-17: card-address hygiene (placeholders like "Unknown" never reach the geocoder)
import { usableOfferAddress, resolveCardPoints } from '../../lib/offers/offer-address.js';
// 2026-08-17 (Melody: "get details like we do for venues"): the venue Places adapter is the
// fallback resolver for partial card addresses ("Terminal B, Departures: Zone 14").
import { resolvePlaceByTextSearch } from '../../lib/venue/venue-address-resolver.js';
import { haversineDistanceMiles } from '../../lib/location/geo.js';
// 2026-02-17: Shared utilities for structured analytics columns
import { getDayPartKey, getLocalHour, getLocalDow, getLocalDateString } from '../../lib/location/daypart.js';
import { coordsKey } from '../../lib/location/coords-key.js';
import { normalizeCoordinates } from '../../../shared/coordinates.js';
import { latLngToCell } from 'h3-js';
// 2026-04-16: FIX — resolve driver timezone from coords so temporal columns are local, not UTC
// 2026-08-17: also from the geocoded pickup address (first address on the card) — see Phase 2
import { resolveTimezoneFromCoords } from '../../lib/location/resolveTimezone.js';
import { offerHookLimiter } from '../../middleware/rate-limit.js';
// 2026-08-17 (race/duplicate review): idempotency for double fires + bounded memos for
// the Google lookups an airport queue repeats verbatim ("Terminal B…" every offer).
import { requestFingerprint, createRequestDedup, createTtlMemo, DEFAULT_DEDUP_TTL_MS } from '../../lib/offers/request-dedup.js';
import { createOfferAttemptAudit } from '../../lib/offers/attempt-audit.js';
import { tagLog } from '../../logger/workflow.js';

// Auth model (2026-08-11, auth-hardening Item 7 partially closed): Siri
// Shortcuts can't send JWTs, so identity here is the per-user shortcut token
// (x-shortcut-token). /analyze-offer stays token-OPTIONAL (an untokened legacy
// Shortcut still gets a decision; its offer just isn't stored per-user); the
// read/mutate endpoints below are token-REQUIRED. All four are rate-limited.
const router = Router();

// ═══ IDEMPOTENCY (2026-08-17, race/duplicate review finding #1) ═════════════════
// An identical request (same token/device/ip + same text or image bytes) inside
// DUPLICATE_WINDOW replays the FIRST request's Phase-1 answer and runs neither
// Phase 1 nor Phase 2 again — one row, one pg_notify, one set of model/Google calls.
// Still-in-flight originals are JOINED (the phone-timed-out-and-resent case gets the
// same answer the moment it exists). This map is per instance; the storage-level
// guard in Phase 2 (request_hash within the same window, under the per-driver
// session lock) covers duplicates that land on different Cloud Run instances.
const requestDedup = createRequestDedup({ ttlMs: DEFAULT_DEDUP_TTL_MS });
const DUPLICATE_WINDOW_SEC = Math.round(DEFAULT_DEDUP_TTL_MS / 1000);
// The storage-level guard compares REQUEST arrival times (parsed_data_json.request_at, epoch
// ms) so its window is exactly DUPLICATE_WINDOW like the in-memory gate — created_at is
// STORAGE time, which Phase 2 delays by 5-45 s (live test 2026-08-17: a re-send at 55 s was
// stored 63 s after the first row and slipped past a created_at window). The created_at
// bound below only keeps the lookup on the (scope, created_at) index.
const STORAGE_LOOKBACK_SEC = DUPLICATE_WINDOW_SEC + 60;
// Transient connection errors inside the Phase-2 transaction get ONE retry — db.transaction
// checks out a client, so the pool-level retry in connection-manager.js does not apply.
// Drizzle wraps driver errors (DrizzleQueryError: the SQLSTATE is on err.cause.code, and a
// termination during ROLLBACK surfaces as a CODELESS "not queryable" cause), so classify
// through the wrapper (same shape venue-cache.js / consolidator.js already read).
const TRANSIENT_PG_CODES = new Set(['57P01', '57P02', '57P03', '08000', '08003', '08006', '08001', '08004', '40P01', '40001']);
const isTransientPgError = (err) => {
  const code = err?.cause?.code ?? err?.code;
  if (TRANSIENT_PG_CODES.has(code)) return true;
  const msg = `${err?.cause?.message ?? ''} ${err?.message ?? ''}`;
  return /Connection terminated|not queryable|ECONNRESET|ECONNREFUSED|EPIPE|connection.*(closed|ended)/i.test(msg);
};
// Bounded memos for pure Google lookups (same string + same ~1 km anchor → same answer;
// a tz ID never changes for a point). Only successful answers are memoized.
const GEO_MEMO_TTL_MS = 10 * 60_000;
const geocodeMemo = createTtlMemo({ ttlMs: GEO_MEMO_TTL_MS, maxEntries: 500 });
const placesMemo = createTtlMemo({ ttlMs: GEO_MEMO_TTL_MS, maxEntries: 500 });
const tzMemo = createTtlMemo({ ttlMs: 12 * 3600_000, maxEntries: 2000 });
const memoKeyFor = (text, anchor) => `${text}|${anchor ? `${anchor.lat.toFixed(2)},${anchor.lng.toFixed(2)}` : '-'}`;

// 2026-08-11: Shortcut-token auth for the offer read/mutate endpoints below.
// The Shortcut already sends this token for /analyze-offer; the same token is
// the identity for history/override/cleanup. device_id is NOT a credential —
// it was the only "ownership" scope here before, which let anyone read or
// delete any device's offers (multi-user scoping sweep, Phase A finding 2).
async function requireShortcutUser(req, res, next) {
  const token = req.get('x-shortcut-token') || req.body?.shortcut_token || req.query?.shortcut_token || null;
  if (!token) {
    return res.status(401).json({ error: 'shortcut_token required (header x-shortcut-token or shortcut_token field)' });
  }
  try {
    const { userId } = await resolveRuleset(token);
    if (!userId) {
      return res.status(401).json({ error: 'invalid shortcut token' });
    }
    req.shortcutUserId = userId;
    next();
  } catch (err) {
    console.error('[HOOKS] shortcut token resolution failed:', err.message);
    res.status(500).json({ error: 'token_resolution_failed' });
  }
}

// Coerce model-sourced numerics — vision JSON can carry numbers as strings ("1.14"),
// and .toFixed on a string threw a TypeError → 500 (adversarial review 2026-07-03).
// 2026-08-26 (review): a model that answers "$750" or "1,234.50" used to coerce to null,
// and a null money field is INVISIBLE to every gate — the sanity tripwire saw nothing to
// check and the model's ACCEPT stood with the garbage rendered straight into the
// notification. Strip the currency dressing so the number reaches the gates; anything
// still unparseable stays null (a missing number, honestly missing).
const toNum = offerNumber;

// Unrenderable data is never an implicit rejection or acceptance.
function respondNoData(res, startTime, dedupClaim, priorReason, ruleReceipt) {
  const payload = {
    success: true, voice: 'No data. Decide manually.', notification: 'NO DATA: no data',
    decision: 'NO DATA', ...ruleReceipt, analyzed_at: new Date().toISOString(),
    response_time_ms: Date.now() - startTime, reason: 'no data', notices: [],
  };
  dedupClaim?.fail(new Error(`unrenderable verdict (${priorReason || 'no reason'}) — not cached for replay`));
  res.json(payload);
  return payload;
}

// Lead with the decision and the full-ride rates. Active-mile rules
// retain a separately labeled decision rate.
function buildVoiceLine(decision, perMile, totalMiles, reason, { delivery, spoken, active }) {
  const decisionWord = decision === 'ACCEPT' ? 'Accept'
    : decision === 'REJECT' ? 'Reject'
    : String(decision || '').toLowerCase().replace(/^./, c => c.toUpperCase());

  // 2026-08-26: the tripwire's NO DATA is a different message from "nothing parsed" — the
  // driver must know the numbers were READ but cannot be trusted.
  if (decision === 'NO DATA' && /implausible/i.test(reason || '')) {
    return 'No data. Numbers look wrong. Decide manually.';
  }
  if (decision === 'NO DATA' && /^delivery off$/i.test(reason || '')) {
    return 'No data. Delivery offers are off in your rules.';
  }

  // 2026-04-16: FIX — produce an actionable message when offer data couldn't be parsed,
  // instead of bare "Unknown." which gives Siri nothing useful to speak.
  if (decision === 'NO DATA' || perMile == null || totalMiles == null || isNaN(perMile) || isNaN(totalMiles)) {
    return 'No data. Decide manually.';
  }

  const ratePhrase = spoken || formatPerMileForVoice(perMile);
  const activePhrase = active ? `, ${formatPerMileForVoice(perMile)} trip miles only` : '';
  const milesRounded = Math.round(totalMiles);
  // Delivery: the card's one line is the TOTAL (restaurant + drop) — say so, to the tenth.
  const milesPhrase = delivery
    ? `${Number(totalMiles).toFixed(1)} miles total, delivery`
    : `${milesRounded} mile${milesRounded === 1 ? '' : 's'}`;

  // Map terse Phase-1 reason tokens → spoken qualifier phrases.
  // Order matters (first match wins): 'too far' before 'time', 'fallback' before 'low',
  // 'low hourly' (delivery) before 'low'.
  const qualifierMap = [
    ['too far', 'too far'],
    ['rating', 'low rider rating'],
    ['fallback', 'fallback accept'],
    ['pickup', 'long pickup'],
    ['over time', 'too long'],
    ['floor', 'below floor'],
    ['low hourly', 'below your hourly floor'],
    ['low', 'rate too low'],
  ];
  let qualifier = '';
  const reasonLower = (reason || '').toLowerCase();
  for (const [token, phrase] of qualifierMap) {
    if (reasonLower.includes(token)) { qualifier = `, ${phrase}`; break; }
  }

  return `${decisionWord}. ${ratePhrase}${activePhrase}, ${milesPhrase}${qualifier}.`;
}

// 2026-06-20: Build the terse Phase-1 reason string from the rules-engine reasonKind,
// preserving the legacy format exactly: "$1.14 8.3mi" (accept), "$0.78 14.0mi low",
// "$1.05 18.0mi floor prem", "$0.90 22.0mi too far", "$1.00 5.0mi rating".
// Premium appends " prem" to every kind except "rating" (matches legacy fallback).
function terseReason(reasonKind, perMile, totalMiles, tier) {
  const base = `$${perMile.toFixed(2)} ${totalMiles}mi`;
  const tag = tier === 'premium' ? ' prem'
    : tier === 'comfort' ? ' comf'
    : tier === 'xl' ? ' xl'
    : '';
  switch (reasonKind) {
    case 'accept':          return `${base}${tag}`;
    case 'accept_fallback': return `${base} fallback${tag}`;   // v3 ARP (spec: ACCEPT (FALLBACK))
    case 'floor':           return `${base} floor${tag}`;
    case 'min_floor':       return `${base} min${tag}`;
    case 'pickup':          return `${base} pickup${tag}`;     // v3 pickup limits
    case 'time_limit':      return `${base} over time${tag}`;  // v3 total-time limit
    case 'too_far':         return `${base} too far${tag}`;
    case 'rating':          return `${base} rating`;
    // v3.2 delivery lane (2026-08-26) — "delivery" is the tag; the hourly floor is the one
    // delivery-specific reject (rides never decide on $/hr).
    case 'delivery_accept':  return `${base} delivery`;
    case 'delivery_too_far': return `${base} delivery too far`;
    case 'delivery_low_mi':  return `${base} delivery low`;
    case 'delivery_low_hr':  return `${base} delivery low hourly`;
    case 'delivery_off':     return 'delivery off';
    case 'no_data':          return 'no data';   // never render money for an unread card (review 2026-08-26)
    case 'low':
    default:                return `${base} low${tag}`;
  }
}

// 2026-02-17: Multer for multipart form-data uploads (Siri sends raw image, no base64)
// Memory storage — no disk writes, image stays in RAM as Buffer
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SCREENSHOT_BYTES, files: 2 }, // 5MB max (matches express.json limit)
});

// 2026-06-20: Phase-1 prompts now come from server/lib/offers/rules-engine.js
// (buildPhase1Prompt). Numeric rules are shared with the evaluator. Every model
// verdict is now adjudicated through phase1-decision.js before it can be spoken.

// 2026-07-03 (todo #10): the Phase-2 deep prompt now comes from the rules engine
// (buildPhase2Prompt) — it renders the driver's ACTUAL ruleset, replacing the
// hardcoded English ladder that lived here and drifted from Phase 1 by
// construction the moment per-driver rules existed. The dead `location` param
// (never passed at the call site) is gone with it.

// POST /api/hooks/analyze-offer
// Accepts FOUR input modes:
//   1. JSON with text (OCR):       { text, device_id, latitude, longitude }
//   2. JSON with base64 image:     { image, image_type, device_id, latitude, longitude }
//   3. Multipart form-data:        image file + device_id/latitude/longitude form fields
//      (2026-02-17: Fastest — Siri skips base64 encoding, server handles it in <1ms)
//   4. Raw image body (2026-08-17): Content-Type image/* (or octet-stream), body = the bytes;
//      source/device_id/latitude/longitude as query params; token in the header.
//      (MacroDroid "Content Body: File" — the tool cannot do a named multipart part.)
//
// Multipart detection: multer runs first. If no file uploaded, falls through to JSON body.
// 2026-08-17: multer runs BEFORE the limiter — its keyGenerator reads req.body.device_id,
// which for multipart only exists after multer. Untokened multipart requests used to share
// one per-IP bucket (many drivers behind a carrier NAT = one 20/min bucket). Cost-wise this
// is the same class as express.json, which already parses before the limiter.
router.post('/analyze-offer', upload.array('image', 2), offerHookLimiter, async (req, res, next) => {
  const startTime = Date.now();
  const budget = createPhase1Budget();
  let ruleReceipt = { personal_rules_verified: false, ruleset_version: null, selection_verified: false };
  let dedupClaim = null; // { settle, fail } once this request owns its fingerprint
  // Counts begin after upload parsing and rate limiting, not at the network edge.
  const audit = createOfferAttemptAudit({ write: line => tagLog(['HOOKS'], line) });
  audit.record('received');

  try {
    // 2026-02-17: Normalize input from either JSON body or multipart form fields
    // Multipart: req.files contains the current capture, req.body has text fields
    // JSON: req.body has everything including base64 image string
    //
    // 2026-08-14: field names pass through the deterministic alias table
    // (normalize-offer-body.js) so a hand-built shortcut still gets an answer.
    // A safety net, not silence — a wrong key on a known shortcut is something to
    // TELL the owner about (Melody 2026-08-17: "fix me first"). Supersedes the
    // 2026-07-03 one-off 'lattitude' patch; same fail-loud contract (every remap
    // warn-logged), generalized to all enumerated variants.
    // 2026-08-17: raw image-body mode (MacroDroid "Content Body: File"). The body IS the
    // image — a Buffer must never reach the alias table (Cowork patch, applied here).
    const rawImageBody = Buffer.isBuffer(req.body) && req.body.length > 0;
    const { body: offerBody, remapped } = normalizeOfferBody(rawImageBody ? {} : req.body);
    if (remapped.length) {
      console.warn(`[HOOKS] Field aliases accepted: ${remapped.join(', ')} — update the Shortcut key names`);
    }

    let text, image, image_type, device_id, latitude, longitude, source;
    let buffer = null;
    let pair = null;

    if (rawImageBody) {
      // RAW PATH — MacroDroid Content Body: File (Content-Type image/* or octet-stream). No
      // fields exist, so source / device_id / coordinates ride query params; the token stays
      // in the X-Shortcut-Token header (canonical; ?shortcut_token= accepted for parity).
      // The image type is sniffed from magic bytes so the client's content-type choice is
      // not load-bearing.
      const b = req.body;
      buffer = b;
      image = b.toString('base64');
      image_type = (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) ? 'image/png'
        : (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) ? 'image/jpeg'
        : (b.length > 11 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') ? 'image/webp'
        : (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) ? 'image/gif'
        : ((req.get('content-type') || '').split(';')[0].trim().startsWith('image/')
          ? (req.get('content-type') || '').split(';')[0].trim()
          : 'image/jpeg');
      text = null;
      device_id = req.query.device_id;
      latitude = req.query.latitude;
      longitude = req.query.longitude;
      source = req.query.source || 'android_vision';
      console.log(`[HOOKS] Raw image upload: ${Math.round(b.length / 1024)}KB ${image_type} (file-body mode)`);
    } else if (req.files?.length) {
      // MULTIPART PATH — image came as file upload (raw bytes, no base64 from Siri)
      // Server encodes to base64 here — <1ms on server vs ~200ms on iOS
      const size = req.files.reduce((sum, file) => sum + file.size, 0);
      if (size > MAX_SCREENSHOT_BYTES) {
        audit.record('error', { reason_kind: 'payload_too_large', decision: 'NO DATA', http_status: 413 });
        // Reuse the same spoken 413 as a single oversize upload.
        return next(Object.assign(new Error('Capture exceeds 5 MiB'), { type: 'entity.too.large' }));
      }
      if (req.files.length === 2) {
        pair = req.files.map(file => file.buffer);
      } else {
        buffer = req.files[0].buffer;
        image = buffer.toString('base64');
        image_type = req.files[0].mimetype || 'image/jpeg';
      }
      // Form fields come through req.body even with multer
      text = offerBody.text || null;
      device_id = offerBody.device_id;
      latitude = offerBody.latitude;
      longitude = offerBody.longitude;
      source = offerBody.source || 'siri_vision';
      const sizeKB = Math.round(size / 1024);
      console.log(`[HOOKS] Multipart upload: ${sizeKB}KB ${image_type} (server-encoded base64 in <1ms)`);
    } else {
      // JSON PATH — existing flow (base64 image or OCR text in JSON body)
      ({ text, image, image_type, device_id, latitude, longitude, source = 'siri_shortcut' } = offerBody);
    }

    // 2026-07-03 (todo #10): identity bridge — an unguessable per-user token
    // resolves user_id + per-driver ruleset. Header preferred; form field
    // accepted (Shortcuts dictionaries are easier to edit than headers).
    // No token retains anonymous defaults; a provided invalid token blocks analysis.
    const shortcutToken = req.get('x-shortcut-token') || offerBody.shortcut_token || req.query?.shortcut_token || null;
    // 2026-08-26 (Melody 2026-08-24): self-reported client signature — provenance for
    // forensics ("which OCR client sent this?"), never identity. Header, field or query.
    const shortcutSystem = normalizeShortcutSystem(
      req.get('x-shortcut-system') ?? offerBody.shortcut_system ?? req.query?.shortcut_system,
    );
    if (Array.isArray(image) && image.length === 2 && image.every(data => typeof data === 'string')) {
      pair = image.map(data => Buffer.from(data.replace(/^data:image\/[\w.+-]+;base64,/i, ''), 'base64'));
      image = null;
    }
    audit.set({ input_mode: pair ? 'vision' : image ? (text ? 'mixed' : 'vision') : text ? 'text' : null });
    if (!pair) audit.observeText(text);
    // Never join two OCR transcripts or stringify a photo list.
    if ((text != null && typeof text !== 'string') || (image != null && typeof image !== 'string')) {
      audit.record('error', { reason_kind: 'ambiguous_capture', decision: 'NO DATA', http_status: 400 });
      return res.status(400).json({
        success: false, ...ruleReceipt, decision: 'NO DATA', reason_kind: 'ambiguous_capture',
        reason: 'send one offer', voice: 'No data. Decide manually.', notification: 'NO DATA: send one offer',
        analyzed_at: new Date().toISOString(), response_time_ms: Date.now() - startTime, notices: [],
      });
    }
    if (!text && !image && !pair) {
      audit.record('error', { reason_kind: 'missing_payload', http_status: 400 });
      return res.status(400).json({ error: 'Missing text or image payload' });
    }
    const suppliedCoordinates = latitude !== undefined || longitude !== undefined;
    const offerCoordinates = normalizeCoordinates(latitude, longitude);
    if (suppliedCoordinates && !offerCoordinates) {
      audit.record('error', { reason_kind: 'invalid_coordinates', http_status: 400 });
      return res.status(400).json({
        success: false, decision: 'NO DATA', reason: 'Invalid coordinates',
        reason_kind: 'invalid_coordinates', personal_rules_verified: false,
        ruleset_version: null, analyzed_at: new Date().toISOString(),
        voice: 'No data. Location could not be verified. Retry when safe.',
        notification: 'NO DATA: invalid location. Retry when safe.',
      });
    }

    // 2026-07-03 (todo #10): the per-user ruleset bridge. Token → user + rules;
    // no token → anonymous DEFAULT_RULESET. A provided token must resolve its
    // actual personal rules; a failure returns a spoken NO DATA before analysis.
    // 2026-08-17: resolved BEFORE the idempotency gate — the ruleset hash is part of
    // the fingerprint, so "same card, rules just changed" is a NEW analysis, not a replay
    // (review: the documented test-before-you-drive loop re-sends the same card after a
    // rules edit).
    const { ruleset, userId, version: rulesetVersion, hash: rulesetHash, status: rulesStatus, selectedServices = null } = await budget.run('rules', () => resolveRuleset(shortcutToken));
    audit.owner(userId);
    audit.record('identity');
    if (shortcutToken && (!ruleset || !userId)) {
      audit.record('error', { reason_kind: 'rules_unavailable', decision: 'NO DATA', http_status: 200 });
      return res.json({
        success: false, decision: 'NO DATA', reason: 'Personal rules unavailable',
        personal_rules_verified: false, ruleset_version: null, analyzed_at: new Date().toISOString(),
        reason_kind: rulesStatus || 'rules_unavailable',
        voice: 'No data. Your personal rules could not be verified. Decide manually and retry when safe.',
        notification: 'NO DATA: personal rules unavailable. Retry when safe.',
        response_time_ms: Date.now() - startTime, notices: [],
      });
    }
    ruleReceipt = {
      personal_rules_verified: Boolean(shortcutToken && userId && ruleset),
      ruleset_version: rulesetVersion ?? null,
      selection_verified: selectedServices !== null,
    };
    if (userId) console.log(`[HOOKS] Ruleset resolved: user=${userId} v${rulesetVersion ?? 'default'}`);

    const skipCapture = kind => {
      audit.record('skipped', { decision: 'NO DATA', reason_kind: kind, http_status: 200 });
      const reason = {
        carplay: 'CarPlay screen', gallery: 'photo gallery', not_offer: 'no current offer',
        ambiguous_capture: 'multiple offers',
      }[kind];
      const payload = {
        success: true, ...ruleReceipt, decision: 'NO DATA', reason_kind: kind, reason,
        voice: 'No data. Decide manually.', speak: false, notification: `NO DATA: ${reason}`,
        response_time_ms: Date.now() - startTime, analyzed_at: new Date().toISOString(), notices: [],
      };
      return res.json(payload);
    };
    if (pair) {
      const phone = await budget.run('select_phone', () => selectPhoneCapture(pair, source));
      if (!phone) return skipCapture('ambiguous_capture');
      buffer = phone.buffer;
      image_type = phone.mimeType;
      image = buffer.toString('base64');
      // A text field accompanying two pictures has no reliable frame association.
      text = null;
    } else if (image && !buffer) {
      const prefix = /^data:([^;]+);base64,/i.exec(image);
      if (prefix) image_type = prefix[1];
      image = image.slice(prefix?.[0].length ?? 0).replace(/\s/g, '');
      buffer = Buffer.from(image, 'base64');
    }

    // 1. PRE-PARSE OCR text server-side — regex extraction of price, miles, times
    // 2026-02-16: Deterministic, <1ms, more reliable than LLM math.
    // LLM still gets raw text for addresses, platform, and destination quality analysis.
    const preParsed = text ? parseOfferText(text) : null;
    if (preParsed) {
      console.log(`[HOOKS] 📊 Pre-parsed: $${preParsed.price || '?'} / ${preParsed.total_miles || '?'}mi = $${preParsed.per_mile || '?'}/mi (${preParsed.parse_confidence})`);
    }

    // Screen before replay so an explicit CarPlay source cannot receive a
    // cached phone verdict for the same bytes.
    const screen = await budget.run('capture', () => classifyOfferCapture({ text, source, preParsed, buffer }));
    if (screen) return skipCapture(screen);

    // ═══ IDEMPOTENCY GATE ═════════════════════════════════════════════════════
    // Fingerprint = who (token > device_id > ip) + what (text and/or image bytes)
    // + which rules (ruleset hash; 'default' when none). A hit inside
    // DUPLICATE_WINDOW replays the first answer (or joins it while it is still in
    // flight); nothing below runs twice. Only AUTHORITATIVE answers are settled
    // (see phase1Authoritative) — a model timeout answered by the engine is not
    // cached, so a re-send gets a fresh try. Fail-open: any error in the gate itself
    // falls through to a normal analysis; payloads where neither text nor image is
    // a string are not fingerprinted at all (nothing to compare).
    const requestHash = (typeof text === 'string' || typeof image === 'string')
      ? requestFingerprint({ identity: `${shortcutToken || device_id || req.ip || 'unknown'}|${rulesetHash || 'default'}|${JSON.stringify(selectedServices)}`, text, image })
      : null;
    audit.set({ request_hash: requestHash });
    try {
      let claim = requestHash ? requestDedup.claim(requestHash) : null;
      if (claim?.hit) {
        try {
          const first = await budget.run('duplicate', () => claim.promise);
          const responseTimeMs = Date.now() - startTime;
          console.log(`[HOOKS] Duplicate request from ${device_id || 'anonymous'} (${source}) — identical payload ${Math.round(claim.ageMs / 1000)}s after the first; replaying its answer (${first.decision}), Phase 1/2 skipped`);
          audit.record('dedup_replay', { decision: first.decision, duplicate_age_ms: claim.ageMs, http_status: 200 });
          return res.json({
            ...first, response_time_ms: responseTimeMs, duplicate: true,
            ...(claim.ageMs >= 3000 ? { speak: false } : {}),
          });
        } catch (joinErr) {
          if (joinErr instanceof Phase1Timeout) throw joinErr;
          // The original failed or is hung — compute fresh (and own the key if it is free).
          console.warn(`[HOOKS] Duplicate request could not replay (${joinErr.message}) — analyzing fresh`);
          audit.record('dedup_retry');
          claim = requestDedup.claim(requestHash);
        }
      }
      if (claim && !claim.hit) dedupClaim = claim;
    } catch (dedupErr) {
      if (dedupErr instanceof Phase1Timeout) throw dedupErr;
      console.warn(`[HOOKS] Idempotency gate error (${dedupErr.message}) — analyzing normally`);
      audit.record('dedup_error');
      dedupClaim = null;
    }

    console.log(`[HOOKS] 📱 Incoming from ${device_id || 'anonymous'} (${source}${shortcutSystem ? ` via ${shortcutSystem}` : ''})`);

    // Six-decimal representation does not claim sensor accuracy. Zero is valid.
    const lat = offerCoordinates?.lat ?? null;
    const lng = offerCoordinates?.lng ?? null;

    // Market slug uses coarse 1-decimal buckets for geographic clustering
    const market = offerCoordinates ? `${lat.toFixed(1)}_${lng.toFixed(1)}` : null;

    // ═══════════════════════════════════════════════════════════════════════
    // PHASE 1 — SYNCHRONOUS: Fast Flash decision for Siri (<2s target)
    // 2026-02-28: Lean prompt, compressed pre-parse, minimal tokens
    // ═══════════════════════════════════════════════════════════════════════

    // Compressed pre-parse injection — single line to minimize tokens
    const preParseOneLiner = preParsed && preParsed.parse_confidence !== 'minimal'
      ? `PRE-PARSED: $${preParsed.price ?? '?'} | ${preParsed.pickup_minutes ?? '?'}min/${preParsed.pickup_miles ?? '?'}mi pickup | ${preParsed.pickup_wait_minutes ?? '?'}min wait | ${preParsed.ride_minutes ?? '?'}min/${preParsed.ride_miles ?? '?'}mi ride | $${preParsed.per_mile ?? '?'}/mi | ${preParsed.product_type || '?'}`
      : '';

    // Build lean user message — text path gets compressed pre-parse + raw text
    const phase1UserMessage = text
      ? `${preParseOneLiner ? preParseOneLiner + '\n' : ''}Offer text: "${text}"`
      : 'Analyze this ride offer screenshot.';

    // 2026-02-16: Build images array for vision path (Siri Vision shortcut sends base64 screenshot)
    // 2026-07-03: image is included whenever present — previously text+image
    // requests dropped the screenshot. Spec Data Priority: use BOTH Vision and OCR.
    const images = [];
    const prepareImage = async () => {
      if (!image) return;
      let imageData = image;
      let mimeType = image_type || 'image/jpeg';
      const originalKB = Math.round(imageData.length / 1024);
      const ds = await downscaleOfferImage(buffer, mimeType);
      if (ds.downscaled) {
        imageData = ds.buffer.toString('base64');
        mimeType = ds.mimeType;
      }
      images.push({ mimeType, data: imageData });
      console.log(`[HOOKS] Vision mode: ${Math.round(imageData.length / 1024)}KB base64 (${mimeType})${ds.downscaled ? ` — downscaled from ${originalKB}KB` : ''}`);
    };

    // 2026-03-29: Tier-aware prompt selection — share/standard/premium (+ v3 comfort/xl)
    // 2026-07-03: share.auto_reject wired — explicitly false routes share offers
    // through standard rules instead of the short-circuit (engine self-remaps too).
    // 2026-08-26 (review): offer_kind is the authority for the delivery lane — the parser
    // only names a delivery product once the card SHAPE agrees, and a ride card that merely
    // contains the word "Delivery" (a street name, a restaurant) must stay a ride.
    let tier = preParsed?.offer_kind === 'delivery' ? 'delivery' : classifyTier(preParsed?.product_type, ruleset);
    if (tier === 'share' && ruleset.share?.auto_reject === false) tier = 'standard';
    // Vision-only requests can't classify tier before the model looks at the
    // screenshot, so they get the multi-tier vision prompt (the model identifies
    // the product and applies that tier's rules). Text requests keep the exact
    // per-tier prompt with the same extraction contract.
    const phase1SystemPrompt = text
      ? buildPhase1Prompt(tier, ruleset)
      : buildPhase1VisionPrompt(ruleset);

    // The same arithmetic/selection boundary handles OCR, vision and mixed cards.
    // A deterministic ride rejection is final; a potential acceptance still needs
    // the model's judgment checks. Delivery has no ride judgment gates.
    const adjudicate = model => adjudicatePhase1({ preParsed, model, ruleset, selectedServices });
    const earlyResult = adjudicate(null);
    const earlyFinal = earlyResult.reason_kind === 'share'
      || earlyResult.reason_kind === 'service_disabled'
      || earlyResult.implausible === true
      || earlyResult.reason_kind === 'delivery_off'
      // A delivery label alone cannot supply missing fare/duration/distance.
      // Incomplete OCR continues to the model, which also receives any screenshot.
      || (text && tier === 'delivery' && preParsed?.parse_confidence === 'full')
      || (text && preParsed?.parse_confidence === 'full' && earlyResult.decision === 'REJECT');
    let phase1Result = earlyFinal ? earlyResult : null;
    let phase1Response = null;
    let phase1Authoritative = true;
    if (phase1Result && text && phase1Result.decision === 'REJECT') {
      const enabledNotices = ruleset.global?.notices || {};
      phase1Result.notices = [
        ['on_the_way_filter', /\bon the way\b/i],
        ['verified_rider', /\bverified\b/i],
      ].filter(([key, re]) => enabledNotices[key] && re.test(text))
        .map(([key]) => NOTICE_LABELS[key]);
    }

    if (!phase1Result) {
      if (image) await budget.run('resize', prepareImage);
      console.log(`[HOOKS] Phase 1: calling OFFER_ANALYZER [${tier}]${images.length ? ' [vision]' : ''}`);
      let timedOut = false;
      try {
        phase1Response = await budget.run('model', signal => callModel('OFFER_ANALYZER', {
          system: phase1SystemPrompt, user: phase1UserMessage, images, signal,
        }));
      } catch (aiErr) {
        timedOut = aiErr instanceof Phase1Timeout;
        console.warn(`[HOOKS] Phase 1 model unavailable (${timedOut ? 'deadline' : 'transport error'})`);
      }
      const parsed = phase1Response?.success ? parseModelJson(phase1Response.text) : null;
      const model = parsed?.ok ? normalizePhase1Model(parsed.value) : null;
      phase1Authoritative = model !== null;
      phase1Result = adjudicate(model);
      if (timedOut && phase1Result.decision === 'NO DATA') {
        phase1Result.reason_kind = 'phase1_timeout';
        phase1Result.reason = 'analysis timed out';
      }
      if (phase1Result.reason_kind === 'judgment_unavailable') phase1Authoritative = false;
      if (!model) console.warn('[HOOKS] Phase 1 did not deliver a valid verdict; no ride acceptance without judgment checks');
    }
    const effectiveTier = phase1Result.tier;
    audit.set({
      platform: normalizeOfferPlatform(phase1Result.platform) || normalizeOfferPlatform(preParsed?.platform_hint),
      product_type: phase1Result.product_type,
      offer_kind: phase1Result.offer_kind,
      phase1_authoritative: phase1Authoritative,
    });
    if (!phase1Result.reason && phase1Result.decision !== 'NO DATA') {
      phase1Result.reason = terseReason(phase1Result.reason_kind, phase1Result.decision_per_mile,
        phase1Result.decision_miles.toFixed(1), effectiveTier);
    }

    // Extract decision fields from normalized result
    const decision = phase1Result.decision || 'REJECT';
    // 2026-03-29: Accept both "reason" (new terse) and "reasoning" (legacy) field names
    let reason = phase1Result.reason || phase1Result.reasoning || '';
    const confidence = phase1Result.confidence || 0;

    const responseTimeMs = Date.now() - startTime;

    // Terse notification for the driver's short offer-response window.
    // Format: "ACCEPT: $1.14 8.2mi core" or "REJECT: $0.78 14.0mi too far"
    // Server builds from pre-parsed data when AI reason is missing/verbose.
    // (toNum is module-level since 2026-08-26 — the final sanity gate above needs it too.)
    const perMileValue = toNum(phase1Result.decision_per_mile ?? phase1Result.per_mile);
    const totalMi = toNum(phase1Result.decision_miles ?? phase1Result.total_miles);
    // Keep the model-authored terse reason ("$1.34 6.1mi …") consistent with the recomputed
    // figure so voice and notification never disagree on the $/mi.
    if (perMileValue != null && typeof reason === 'string') {
      reason = reason.replace(/^\$\d+(?:\.\d{1,2})?(?=\s|\/|$)/, `$${perMileValue.toFixed(2)}`);
    }
    // 2026-07-03: renamed from `terseReason` — that const shadowed the module-level
    // terseReason() FUNCTION across this whole handler scope (temporal dead zone),
    // so the deterministic fallback crashed with a ReferenceError → 500 to Siri
    // exactly when it was needed. Confirmed live bug (ground-truth sweep 2026-07-03).
    const terseReasonText = reason || (perMileValue !== null && totalMi !== null
      ? `$${perMileValue.toFixed(2)} ${totalMi.toFixed(1)}mi`
      : '');

    // v3: ACCEPT (FALLBACK) label (spec: Acceptance Rate Protection) + observed
    // notices ("Verified Rider" / "Filter Detected" / "Deadhead Reduction Pickup").
    // The `decision` FIELD stays plain ACCEPT/REJECT/NO DATA — only display strings change.
    const isFallbackAccept = decision === 'ACCEPT' && phase1Result.fallback === true;
    const decisionLabel = isFallbackAccept ? 'ACCEPT (FALLBACK)' : decision;
    const noticesArr = Array.isArray(phase1Result.notices)
      ? phase1Result.notices.filter((n) => typeof n === 'string' && n.length <= 40).slice(0, 4)
      : [];
    // Certain product identities can reject before numeric validation. Their
    // categorical verdict survives bad OCR, but their money must not be spoken.
    const numericNoticesAllowed = checkSanity(phase1Result, ruleset).ok;
    const feedback = offerFeedback(phase1Result, numericNoticesAllowed);
    const active = phase1Result.decision_basis === 'active_time';
    // v3.1 (2026-08-17, Melody D4): optional $/hr readout — pay ÷ total minutes × 60,
    // computed here from the numbers we already trust (never asked of the model, never a
    // decider — hourly is telemetry per the 2026-08-11/14 doctrine). Rendered on the
    // notification and spoken as a short tail when the driver enabled it.
    let hourlyPhrase = null;
    if (numericNoticesAllowed && ruleset.global?.notices?.hourly_rate) {
      const hrPrice = toNum(phase1Result.price);
      const hrMinutes = toNum(phase1Result.total_minutes);
      if (hrPrice > 0 && hrMinutes > 0 && decision !== 'NO DATA') {
        const perHour = Math.round((hrPrice / hrMinutes) * 60);
        noticesArr.push(`$${perHour}/hr`);
        hourlyPhrase = `about ${perHour} dollars an hour`;
      }
    }
    // v3.2 delivery (2026-08-26): $/hr IS the delivery decider, so it is always shown for a
    // delivery verdict (independent of the ride-side "$/hr" telemetry switch), and the tip
    // line is always disclosed — the driver must know the fare counts an EXPECTED tip.
    const isDelivery = effectiveTier === 'delivery' || phase1Result.offer_kind === 'delivery';
    let deliveryHourlyPhrase = null;
    if (numericNoticesAllowed && isDelivery && decision !== 'NO DATA') {
      const dPrice = toNum(phase1Result.price);
      const dMinutes = toNum(phase1Result.total_minutes);
      const dPerHour = toNum(phase1Result.per_hour) ?? ((dPrice > 0 && dMinutes > 0) ? Math.round((dPrice / dMinutes) * 60) : null);
      if (dPerHour != null && !noticesArr.some((n) => /\/hr$/.test(n))) {
        noticesArr.push(`$${dPerHour}/hr`);
        if (!hourlyPhrase) deliveryHourlyPhrase = `about ${dPerHour} dollars an hour`;
      }
      if (preParsed?.tip_included || phase1Result.tip_included === true) noticesArr.push('tip incl.');
    }
    // Avoid repeating the legacy "$/mi miles" prefix. Keep reason unchanged for
    // existing Shortcut clients and label active-rate decisions separately.
    const detail = feedback.rates && !active
      ? terseReasonText.replace(/^\$[\d.]+\s+[\d.]+mi\s*/i, '') : terseReasonText;
    const display = [feedback.rates, active && detail ? `trip only ${detail}` : detail].filter(Boolean).join(' · ');
    const notificationBase = display ? `${decisionLabel}: ${display}` : decisionLabel;
    const notification = noticesArr.length
      ? `${notificationBase} | ${noticesArr.join(' | ')}`
      : notificationBase;

    // ══════════════════════════════════════════════════════════════
    // RESPOND TO SIRI — driver is waiting, every ms counts
    // ══════════════════════════════════════════════════════════════
    const categorical = decision === 'REJECT' && ({
      share: 'Reject. Share tier.', service_disabled: 'Reject. Service not selected.',
    })[phase1Result.reason_kind];
    let voice = categorical
      ? categorical + (feedback.spoken ? ` ${feedback.spoken}.` : '')
      : buildVoiceLine(decision, perMileValue, totalMi, terseReasonText, {
        delivery: isDelivery, spoken: feedback.spoken, active,
      });
    // 2026-08-17 (Melody: "as long as ARP is in the voice, it tells me to take it and I do"):
    // the notification label keys on the `fallback` FLAG, but the spoken tail was sniffed
    // from the reason TEXT — the engine's reason says "fallback", a model-marked fallback
    // accept usually does not, so the phone would show ACCEPT (FALLBACK) but SPEAK a plain
    // "Accept". Key the voice on the same flag as the label.
    if (isFallbackAccept && perMileValue != null && totalMi != null && !/fallback accept/i.test(voice)) {
      voice = voice.replace(/\.$/, ', fallback accept.');
    }
    if (hourlyPhrase && perMileValue != null && totalMi != null) {
      voice = voice.replace(/\.$/, `, ${hourlyPhrase}.`);
    }
    // Delivery: speak the hourly when it decided (low_hr reject) or when the driver asked
    // for it; and the tip call-out when the accept clears a floor by < 15 % with the tip in.
    if (isDelivery && perMileValue != null && totalMi != null) {
      if (deliveryHourlyPhrase && (decision === 'REJECT' && /low hourly/.test(terseReasonText) || ruleset.global?.notices?.hourly_rate)) {
        voice = voice.replace(/\.$/, `, ${deliveryHourlyPhrase}.`);
      }
      if (decision === 'ACCEPT' && phase1Result.tip_thin === true) {
        voice = voice.replace(/\.$/, ' — expected tip included, actual can run lower if the customer trims it.');
      }
    }

    // 2026-08-26 (review): the spoken line and the decision must agree. buildVoiceLine falls
    // back to "No data. Decide manually." whenever the rate or the miles cannot be rendered
    // — if that happens while the decision still claims ACCEPT/REJECT, the phone SAYS one
    // thing and SHOWS another, and the claim rests on numbers we could not print. The
    // honest resolution is the one the driver already heard.
    if (decision !== 'NO DATA' && /^No data\./.test(voice)) {
      console.warn(`[HOOKS] Decision ${decision} has no renderable numbers (per_mile=${perMileValue}, miles=${totalMi}) — the spoken line is "no data", so the verdict is NO DATA (reason was: ${terseReasonText || '-'})`);
      audit.record('result', { decision: 'NO DATA', reason_kind: 'unrenderable_verdict', http_status: 200 });
      audit.record('skipped', { reason_kind: 'unrenderable_verdict' });
      return respondNoData(res, startTime, dedupClaim, terseReasonText, ruleReceipt);
    }

    const service = offerServiceForProduct(phase1Result.product_type, isDelivery ? 'delivery' : 'ride');
    const phase1Payload = {
      ...feedback.fields,
      service,
      reason_kind: phase1Result.reason_kind ?? null,
      ...(phase1Result.reason_kind === 'phase1_timeout' ? { timeout_stage: 'model' } : {}),
      success: true,
      ...ruleReceipt,
      analyzed_at: new Date().toISOString(),
      voice,
      notification,
      decision,
      decision_basis: phase1Result.decision_basis ?? null,
      response_time_ms: Date.now() - startTime,
      // 2026-04-15: Phase-1 reason exposed independently from notification.
      // Same value embedded after the colon in `notification`, but available
      // standalone for Siri Shortcuts that speak decision + display reason
      // separately. For the no-data path this is 'no data'.
      reason: terseReasonText || '',
      // v3: observed notices (empty unless the driver enabled them in their rules).
      notices: noticesArr,
    };
    if (phase1Result.reason_kind !== 'phase1_timeout') budget.check('response');
    // Current joiners share a degraded response too. A subsequent retry
    // gets a new analysis without two simultaneous model calls on timeout.
    dedupClaim?.settle(phase1Payload, { cache: phase1Authoritative });
    res.json(phase1Payload);
    audit.record('result', { decision, reason_kind: phase1Result.reason_kind, http_status: 200 });

    console.log(`[HOOKS] ⚡ Phase 1 responded in ${responseTimeMs}ms: ${decision} $${perMileValue || '?'}/mi [${effectiveTier}]`);

    console.log(`[HOOKS] Phase 1 input=${text ? (image ? 'mixed' : 'text') : 'image'} service=${service ?? 'unknown'} reason=${phase1Payload.reason_kind}`);
    // Anonymous Share decisions need no second sweep.
    if (!userId && phase1Result.reason_kind === 'share') {
      audit.record('skipped', { reason_kind: 'anonymous_share', http_status: 200 });
      return;
    }

    // ═══ NO DATA → no Phase 2 (2026-08-17, Melody: "if the quick one says no offer, we
    // should just not parse it — no reason to send it to the big model") ═══════════
    // A NO DATA verdict used to run the whole Phase 2 anyway: the deep model, the
    // geocode / Places / Timezone calls, and a stored NO DATA row that only cluttered the
    // Offers card and the stats. The driver already heard "No data. Decide manually."
    // On the VISION lane when the fast model did not deliver
    // (phase1Authoritative=false — timeout / unparseable), the screenshot may still be a
    // real offer the deep model can read, so Phase 2 runs and that row is real data.
    // When the fast model looked and said "no ride" (home screen, map, chat), stop here.
    // 2026-08-26: an implausible_parse is NOT a "no offer on screen" — it is a real offer we
    // could not judge, so it runs Phase 2 and stores a row (amber on the Offers card,
    // forensics one click away; the deep model's extraction is kept as data, the spoken
    // NO DATA stays the record). Only for a TOKENED driver: nobody can see an anonymous
    // row, so spending the deep model + Google calls on it would be pure cost (review
    // 2026-08-26). A plain NO DATA (home screen, unreadable) still skips everything.
    // Conflicting concrete OCR/model extractions also retain forensic evidence;
    // neither source becomes trusted money merely because the other disagreed.
    const extractionConflicts = phase1Result.extraction_conflicts || [];
    const storeUncertainExtraction = (phase1Result.implausible === true || extractionConflicts.length > 0) && Boolean(userId);
    if (decision === 'NO DATA' && !storeUncertainExtraction && !(images.length && !phase1Authoritative)) {
      console.log(`[HOOKS] NO DATA${phase1Authoritative ? '' : ' (model did not deliver, text lane)'} — Phase 2 skipped: no deep model, no Google calls, no row`);
      audit.record('skipped', { reason_kind: 'no_data' });
      return;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // PHASE 2 — ASYNC: Registered deep analysis for DB enrichment
    // 2026-02-28: Fire-and-forget after res.json(). Images stay in closure scope.
    // Process-local work, not a durable queue: failure/restart can prevent storage.
    // ═══════════════════════════════════════════════════════════════════════
    const deviceId = device_id || 'anonymous_device';

    (async () => {
      try {
        // A conclusive OCR rejection doesn't need to wait for a JPEG resize.
        if (image && !images.length) await prepareImage();
        // Build rich context for Phase 2 deep analysis
        const locationContext = offerCoordinates
          ? `\nDriver GPS: ${lat}, ${lng} (market: ${market}).`
          : '';

        const preParseBlock = preParsed && preParsed.parse_confidence !== 'minimal' ? `
PRE-PARSED DATA (server-verified):
  Price: ${preParsed.price !== null ? `$${preParsed.price.toFixed(2)}` : 'NOT DETECTED'}
  Pickup: ${preParsed.pickup_minutes !== null ? `${preParsed.pickup_minutes} min, ${preParsed.pickup_miles} mi` : 'NOT DETECTED'}
  Pickup wait: ${preParsed.pickup_wait_minutes ?? 'not shown'}
  Ride: ${preParsed.ride_minutes !== null ? `${preParsed.ride_minutes} min, ${preParsed.ride_miles} mi` : 'NOT DETECTED'}
  Total: ${preParsed.total_miles !== null ? `${preParsed.total_miles.toFixed(1)} mi, ${preParsed.total_minutes} min` : 'NOT DETECTED'}
  $/mile: ${preParsed.per_mile !== null ? `$${preParsed.per_mile.toFixed(2)}` : 'CALCULATE'}
  Product: ${preParsed.product_type || 'DETECT'}
  Surge: ${preParsed.surge !== null ? `$${preParsed.surge}` : 'none'}` : '';

        // 2026-03-29: Inject tier so Phase 2 applies correct rule set
        const tierContext = `\nTIER: ${effectiveTier.toUpperCase()} (${phase1Result.product_type || preParsed?.product_type || 'unknown'}). Apply ${effectiveTier} rules above.`;
        // 2026-07-03: Phase-2 prompt rendered from the SAME ruleset as Phase 1
        // (rules-engine.buildPhase2Prompt) — per-driver rules govern the stored
        // reasoning too, not just what Siri speaks.
        const phase2System = buildPhase2Prompt(ruleset) + locationContext + tierContext + preParseBlock;

        const phase2UserMessage = text
          ? `Offer text: "${text}"`
          : 'Analyze this ride offer screenshot in detail.';

        // Phase 2 AI call — OFFER_ANALYZER_DEEP for rich reasoning
        // The 45s deadline aborts local transport and bounds this background phase.
        // Client cancellation does not guarantee upstream computation/billing stops.
        const PHASE2_TIMEOUT_MS = 45000;
        console.log(`[HOOKS] 🔬 PHASE 2: Calling OFFER_ANALYZER_DEEP (${PHASE2_TIMEOUT_MS / 1000}s timeout)...`);
        const phase2Start = Date.now();

        let deepResult = null;
        // 2026-06-11: derive from the model callModel ACTUALLY resolved (captures a Phase-1 503→flash
        // fallback too) instead of a hardcoded literal that silently lies after a fleet migration.
        // 2026-07-03: when the model never answered (timeout/failure), the deterministic
        // engine decided — record that honestly instead of naming a model that didn't run.
        let aiModelUsed = phase1Response?.model
          || (phase1Response?.success ? getRoleConfig('OFFER_ANALYZER', { hasImages: images.length > 0 }).model : 'rules-engine-deterministic');
        let phase2RawText = null;

        let phase2Timer;
        const phase2Controller = new AbortController();
        try {
          const phase2Promise = callModel('OFFER_ANALYZER_DEEP', {
            system: phase2System,
            user: phase2UserMessage,
            images, signal: phase2Controller.signal,
          });
          const timeoutPromise = new Promise((_, reject) => {
            phase2Timer = setTimeout(() => {
              phase2Controller.abort();
              reject(new Error(`Phase 2 timed out after ${PHASE2_TIMEOUT_MS / 1000}s`));
            }, PHASE2_TIMEOUT_MS);
          });
          const phase2Response = await Promise.race([phase2Promise, timeoutPromise]);

          if (phase2Response?.success) {
            phase2RawText = phase2Response.text;
            const parsedDeep = parseModelJson(phase2Response.text, { unwrap: false }); // keep the envelope
            if (!parsedDeep.ok || !parsedDeep.value || typeof parsedDeep.value !== 'object' || Array.isArray(parsedDeep.value)
              || (parsedDeep.value.parsed_data != null && (typeof parsedDeep.value.parsed_data !== 'object' || Array.isArray(parsedDeep.value.parsed_data)))) {
              throw new Error('Phase 2 reply did not contain a valid extraction object');
            }
            deepResult = parsedDeep.value;
            aiModelUsed = phase2Response.model || getRoleConfig('OFFER_ANALYZER_DEEP', { hasImages: images.length > 0 }).model; // Preserve actual retry provenance when supplied.
            console.log(`[HOOKS] 🔬 PHASE 2 DONE (${Date.now() - phase2Start}ms): ai_model=${aiModelUsed}, decision=${deepResult.decision}`);
          } else {
            console.warn(`[HOOKS] Phase 2 AI call failed: ${phase2Response?.error || 'no response'} — falling back to Phase 1 result`);
          }
        } catch (phase2Err) {
          console.warn(`[HOOKS] Phase 2 error: ${phase2Err.message} — falling back to Phase 1 result`);
        } finally {
          clearTimeout(phase2Timer);
        }

        // Use deep result for EXTRACTION, but the stored decision is what Siri
        // SPOKE (Phase 1 under the driver's rules). 2026-07-03: previously
        // deepResult.decision silently replaced it — the e2e run caught Phase 2
        // overriding a spoken time-limit REJECT with ACCEPT, which would make the
        // outcomes card show a recommendation that never happened. Deep dissent
        // is preserved as data (deep_decision + prefixed reasoning), not history.
        const dbParsedData = deepResult?.parsed_data || phase1Result;
        // Preserve fast/text evidence; deep extraction may fill an unidentified
        // platform. Keep the typed row, raw JSON and realtime event consistent.
        const platform = normalizeOfferPlatform(phase1Result.platform)
          ?? normalizeOfferPlatform(dbParsedData.platform) ?? 'unknown';
        const phase1NumbersComplete = phase1Result.price > 0 && phase1Result.total_miles > 0 && phase1Result.total_minutes > 0;
        // Choose one extraction bundle. Never combine a Phase-1 total with different
        // deep-model legs, or fill only the stored duration from another source.
        const storageSource = phase1NumbersComplete ? phase1Result : {
          ...dbParsedData, total_miles: dbParsedData.total_miles ?? dbParsedData.miles,
        };
        const storageNumbers = mergePhase1Extraction(null, storageSource);
        const storageSanity = checkSanity(storageNumbers, ruleset);
        const storageImplausible = phase1Result.implausible === true || !storageSanity.ok;
        const storageQuarantined = storageImplausible || extractionConflicts.length > 0;
        const dbDecision = decision;
        const deepDisagrees = deepResult?.decision != null && deepResult.decision !== decision;
        const dbReasoning = deepResult?.reasoning
          ? (deepDisagrees ? `[deep model dissents: ${deepResult.decision}] ${deepResult.reasoning}` : deepResult.reasoning)
          : reason;
        const dbConfidence = deepResult?.confidence ?? confidence; // ?? not || — a legit model confidence of 0 must survive
        const locationAnalysis = deepResult?.location_analysis || null;

        // Merge all parsed data for the raw JSON column
        const mergedParsedData = {
          ...(preParsed || {}),
          ...dbParsedData,
          ...storageNumbers,
          platform,
          // Versioned adjudication provenance applies only to newly analyzed rows.
          // Keep the original fast extraction when a deep bundle fills its blanks.
          phase1_contract_version: 1,
          phase1_result: phase1Result,
          storage_metrics_source: phase1NumbersComplete ? 'phase1' : (deepResult?.parsed_data ? 'phase2' : 'phase1'),
          storage_quarantined: storageQuarantined,
          extraction_conflicts: extractionConflicts,
          decision_basis: phase1Result.decision_basis ?? null,
          decision_per_mile: phase1Result.decision_per_mile ?? null,
          decision_miles: phase1Result.decision_miles ?? null,
          decision_minutes: phase1Result.decision_minutes ?? null,
          selected_services: selectedServices,
          selection_verified: selectedServices !== null,
          location_analysis: locationAnalysis,
          // Phase-2's independent verdict — training signal, never the record.
          deep_decision: deepResult?.decision ?? null,
          deep_disagrees: deepDisagrees,
          // v3.2 (2026-08-26): provenance + lane facts the Offers card renders.
          reason_kind: phase1Result.reason_kind ?? null,          // 'implausible_parse' | 'delivery_*' | engine kinds | null (model-authored)
          implausible: storageImplausible,
          implausible_problems: storageImplausible
            ? [...new Set([...(phase1Result.implausible_problems || []), ...storageSanity.problems])] : null,
          offer_kind: effectiveTier === 'delivery' ? 'delivery' : 'ride',
          tip_included: storageNumbers.tip_included,
          shortcut_system: shortcutSystem,                          // self-reported client (never identity)
        };

        // 2026-02-17: Compute geographic columns
        const coordKeyValue = offerCoordinates ? coordsKey(lat, lng) : null;
        const h3Index = offerCoordinates ? latLngToCell(lat, lng, 8) : null;

        // ═══ TIMEZONE + CARD-ADDRESS GEOCODE ═════════════════════════════════════
        // 2026-04-16: FIX — temporal columns must reflect driver's local time, not UTC.
        // 2026-07-06 (Melody): NO NULLS, NO FALLBACKS — a row without real local-time
        // context poisons time-of-day analytics (Indiana incident). If nothing real
        // resolves, the row is NOT stored (we're post-response, fire-and-forget).
        // 2026-08-17 (Melody: "resolve the timezone from the offer['s] address — that is
        // the first address on the screen"): the canonical shortcuts send NO GPS (prod
        // audit 2026-08-17: 0 of 69 recent rows), so every stored row's timezone rode on
        // the driver's LAST APP SNAPSHOT — session-scoped, stale the moment they work
        // away from where they last opened the app. The pickup address (first address on
        // the card — parse contract, docs/OFFER_ANALYZER_DRIVER_RULESET.md) is
        // offer-scoped truth printed on every card. Ladder, freshest REAL evidence first:
        //   1. Offer's own GPS coords            → Google Timezone API
        //   2. Pickup address → Google Geocoding → Google Timezone API   [2026-08-17]
        //   3. Tokened driver's current SNAPSHOT row (GPS-resolved when the app was opened)
        //   4. Nothing real → the row is NOT stored.
        // Every path is coords → Google Timezone API (app_rules timezone-gps-only);
        // provenance lands in parsed_data_json.timezone_source ('gps' | 'pickup_address'
        // | 'snapshot'). All derivation goes through the shared/dayparts.js adapter (h23-safe).

        // Tokened driver's current app snapshot: (a) timezone source #3, (b) the ANCHOR
        // (geocode bias + Places distance gate) — but only while fresh: a snapshot older
        // than SNAPSHOT_ANCHOR_MAX_HOURS says nothing about where the driver is NOW, and
        // anchoring city-less card strings to it would fabricate coordinates near a place
        // they left (review finding 2026-08-17). Its timezone still serves as source #3
        // (Melody's 2026-07-06 ladder), just not as an anchor.
        const SNAPSHOT_ANCHOR_MAX_HOURS = 12;
        let snapshot = null; // { timezone, lat, lng, ageHours, fresh }
        if (userId) {
          try {
            const snapRes = await db.execute(sql`
              SELECT s.timezone, s.lat, s.lng, s.created_at
              FROM users u
              JOIN snapshots s ON s.snapshot_id = u.current_snapshot_id AND s.user_id = u.user_id
              WHERE u.user_id = ${userId}
              LIMIT 1`);
            const row = snapRes.rows?.[0];
            if (row) {
              // created_at is the phone's clock (snapshot.js) — a device a minute ahead yields a
              // negative age; that is a FRESH snapshot, not a stale one (review 2026-08-17).
              const rawAge = row.created_at ? (Date.now() - new Date(row.created_at).getTime()) / 3600000 : null;
              const ageHours = Number.isFinite(rawAge) ? Math.max(0, rawAge) : null;
              const snapshotPoint = normalizeCoordinates(row.lat, row.lng);
              snapshot = {
                timezone: row.timezone || null,
                lat: snapshotPoint?.lat ?? null, lng: snapshotPoint?.lng ?? null,
                ageHours,
                fresh: ageHours != null && ageHours <= SNAPSHOT_ANCHOR_MAX_HOURS,
              };
              if (!snapshot.fresh) console.log(`[HOOKS] Snapshot is ${ageHours == null ? 'undated' : `${ageHours.toFixed(1)}h old`} — timezone source only, not a geocode anchor`);
            }
          } catch (snapErr) {
            console.warn(`[HOOKS] Snapshot lookup failed (${snapErr.message}) — no snapshot timezone / geocode anchor`);
          }
        }

        // Geocode the card addresses ONCE: pickup coords feed timezone step 2, and both
        // feed the pickup/dropoff columns + geography audit in the INSERT below.
        // Placeholders ("Unknown", "not visible") never reach Google (usableOfferAddress) —
        // Places would happily return "Parts Unknown, Fort Worth" for "Unknown".
        // Bias toward the driver's GPS when sent, else their last snapshot: ~15% of live
        // pickup strings are city-less ("Terminal B, Departures: Zone 14") and Google's
        // `bounds` is a BIAS, never a restriction — "…, Denver" still resolves to Denver.
        const pickupAddr = usableOfferAddress(dbParsedData?.pickup);
        const dropoffAddr = usableOfferAddress(dbParsedData?.dropoff);
        if ((dbParsedData?.pickup && !pickupAddr) || (dbParsedData?.dropoff && !dropoffAddr)) {
          console.warn(`[HOOKS] Card address placeholder(s) skipped for geocoding (pickup="${dbParsedData?.pickup ?? ''}", dropoff="${dbParsedData?.dropoff ?? ''}")`);
        }
        // ANCHOR = the driver's last known position + how old that knowledge is: GPS (age 0)
        // else a fresh snapshot. It biases the geocoder and bounds what is physically plausible.
        const geoBias = offerCoordinates ? { lat, lng, ageHours: 0 }
          : (snapshot?.fresh && Number.isFinite(snapshot.lat) && Number.isFinite(snapshot.lng)) ? { lat: snapshot.lat, lng: snapshot.lng, ageHours: snapshot.ageHours }
          : null;
        // Every Google call on this path is bounded (review 2026-08-17): a hung request must
        // delay, never stall, the row — the fire-and-forget block has no outer timeout.
        const GOOGLE_CALL_TIMEOUT_MS = 8000;
        const bounded = () => AbortSignal.timeout(GOOGLE_CALL_TIMEOUT_MS);
        const geoOpts = { ...(geoBias ? { bias: { lat: geoBias.lat, lng: geoBias.lng, radius_mi: 60 } } : {}) };
        // Memoized per (string, ~1 km anchor cell) for GEO_MEMO_TTL_MS — an airport queue sends the
        // same "Terminal B…" string on every offer; only found results are remembered (a null may
        // be a transient failure). A round-trip card (pickup == dropoff string) geocodes once.
        const geocodeMemoized = async (addr) => {
          const k = memoKeyFor(addr, geoBias);
          const hit = geocodeMemo.get(k);
          if (hit !== undefined) return hit;
          const r = await geocodeEventAddress(addr, undefined, undefined, { ...geoOpts, signal: bounded() });
          if (r) geocodeMemo.set(k, r);
          return r;
        };
        const puGeoP = pickupAddr ? geocodeMemoized(pickupAddr) : Promise.resolve(null);
        const drGeoP = !dropoffAddr ? Promise.resolve(null)
          : dropoffAddr === pickupAddr ? puGeoP // round trip — never pay twice for one string
          : geocodeMemoized(dropoffAddr);
        const [puGeo, drGeo] = await Promise.all([puGeoP, drGeoP]);

        // Resolve BOTH card addresses to at most one trusted point each (place_id + 6-decimal
        // coords), the way venues are resolved — resolveCardPoints (offer-address.js, unit-tested
        // with fakes; rules in OFFER_ANALYZER.md §10.6). A trust CLASS (whole-string match /
        // partial-inside-card-city) is never enough by itself: with an anchor every point must be
        // physically plausible (60 mi + 75 mph × anchor age — "Terminal E, Arrivals" → Boston is
        // refused even though Google called it exact), else the venue Places adapter around the
        // anchor (≤60 mi, kind + name must match the string); with NO anchor the pickup and
        // dropoff must corroborate each other (both city-confirmed, ≤60 mi apart), and Places is
        // never called. Otherwise text-only. Never a fabricated point.
        const PLACES_TRUST_RADIUS_MI = 60;
        const searchPlaces = async (blat, blng, text) => {
          const k = memoKeyFor(text, { lat: blat, lng: blng });
          const hit = placesMemo.get(k);
          if (hit !== undefined) return hit;
          const r = await resolvePlaceByTextSearch(blat, blng, text, { radius: 50000, signal: bounded() });
          if (r.outcome === 'found') placesMemo.set(k, r);
          return r;
        };
        const { pickup: pickupPoint, dropoff: dropoffPoint } = await resolveCardPoints({
          pickup: { address: pickupAddr, geo: puGeo },
          dropoff: { address: dropoffAddr, geo: drGeo },
          anchor: geoBias,
          searchPlaces,
          distanceMi: haversineDistanceMiles,
          nearMi: PLACES_TRUST_RADIUS_MI,
        });

        // Timezone API memo (12 h, ~10 m cells — the same resolved pickup point on every offer
        // in an airport queue): the tz ID of a point does not change; the API URL carries
        // Date.now() so nothing upstream can cache it. Only real answers land.
        const timezoneMemoized = async (tlat, tlng) => {
          const k = `${tlat.toFixed(4)},${tlng.toFixed(4)}`;
          const hit = tzMemo.get(k);
          if (hit !== undefined) return hit;
          const tz = await resolveTimezoneFromCoords(tlat, tlng, { signal: bounded() });
          if (tz) tzMemo.set(k, tz);
          return tz;
        };

        let driverTimezone = null;
        let timezoneSource = null;
        if (offerCoordinates) {
          try {
            driverTimezone = await timezoneMemoized(lat, lng);
            if (driverTimezone) timezoneSource = 'gps';
          } catch (tzErr) {
            console.warn(`[HOOKS] Coord timezone resolution failed (${tzErr.message}) — trying pickup address`);
          }
        }
        if (!driverTimezone && pickupPoint) {
          try {
            const puTz = await timezoneMemoized(pickupPoint.lat, pickupPoint.lng);
            if (puTz) {
              driverTimezone = puTz;
              timezoneSource = 'pickup_address';
              console.log(`[HOOKS] Timezone ${puTz} from pickup address (via ${pickupPoint.via}, trust=${pickupPoint.trust}, corroborated by ${pickupPoint.corroboration}${pickupPoint.distance_mi != null ? ` at ${pickupPoint.distance_mi} mi` : ''}; address redacted from logs 2026-09-10)`);
              // Audit line, NOT a switch: the snapshot is GPS-truth for where the app was
              // LAST OPENED; the pickup is where THIS offer is. A trusted pickup in another
              // zone means the driver moved since (road trip) — visible here, not silent.
              if (snapshot?.timezone && snapshot.timezone !== puTz) {
                console.warn(`[HOOKS] Pickup-address timezone ${puTz} ≠ snapshot timezone ${snapshot.timezone} — storing the offer-scoped (pickup) value`);
              }
            }
          } catch (tzErr) {
            console.warn(`[HOOKS] Pickup-address timezone resolution failed (${tzErr.message}) — trying snapshot row`);
          }
        }
        if (!driverTimezone && snapshot?.timezone) {
          driverTimezone = snapshot.timezone;
          timezoneSource = 'snapshot';
          console.log('[HOOKS] Timezone from current snapshot row');
        }
        if (!driverTimezone) {
          audit.record('store_failed', { reason_kind: 'timezone_unavailable' });
          console.error(
            `[HOOKS] ❌ No timezone derivable (coords: ${offerCoordinates ? 'present but API failed' : 'absent'}, ` +
            `pickup address: ${pickupAddr ? (pickupPoint ? 'resolved but Timezone API failed' : 'unresolvable (no trusted geocode/place)') : 'absent'}, ` +
            `user: ${userId ? 'tokened but no session snapshot' : 'un-tokened device'}) — offer NOT stored. ` +
            'No fallbacks: a row without real local-time context is bad waterfall data.'
          );
          return; // fire-and-forget scope — refuse the INSERT; the decision was already delivered
        }
        mergedParsedData.timezone_source = timezoneSource;

        const now = new Date();
        const localHour = getLocalHour(now, driverTimezone);
        const dayOfWeek = getLocalDow(now, driverTimezone);
        const dayPart = getDayPartKey(localHour);
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
        const localDate = getLocalDateString(now, driverTimezone);

        // 2026-02-17: Session tracking — group offers within 30-min windows.
        // 2026-08-11: chain by user_id when tokened (a driver may switch
        // phones), by device_id only for a REAL untokened device. Untokened
        // AND deviceless requests get a fresh session — previously they all
        // shared the literal 'anonymous_device' bucket, stitching different
        // drivers into one sequence and poisoning seconds_since_last.
        // 2026-08-17 (race review finding #3): the read-then-insert below used to run
        // unlocked — two Phase-2s for one driver in flight together (trip-radar bursts;
        // Phase 2 runs 5-15 s) both read the same "last offer" and both wrote
        // offer_sequence_num = N+1 (the index is not unique). The reads, the INSERT and
        // the NOTIFY now run in ONE transaction under a per-driver advisory lock
        // (pg_advisory_xact_lock — released at COMMIT, held for milliseconds; every
        // Google/model call is already done by here). The same lock serializes the
        // storage-level duplicate guard (finding #1, cross-instance): an identical
        // request_hash stored inside STORAGE_DUPLICATE_WINDOW for this driver means the row
        // already exists — no second row, no second pg_notify.
        const sessionScope = userId ? { kind: 'user', key: userId }
          : device_id ? { kind: 'device', key: deviceId }
          : null;
        let offerSessionId = crypto.randomUUID();
        let offerSequenceNum = 1;
        let secondsSinceLast = null;
        mergedParsedData.request_hash = requestHash; // idempotency key (who + what + rules), see the gate above
        mergedParsedData.request_at = startTime;     // Phase-1 arrival (epoch ms) — the storage guard compares THIS, not created_at

        // 2026-07-03 (todo #10): the pings/patterns dataset — geography audit of the
        // resolved pickup/dropoff points against the driver's avoid rules. Vision said its
        // piece in Phase 1; geometry gets the audit row. Disagreements between the two
        // are exactly the training signal. Only TRUSTED, PRECISE points enter (resolveCardPoints):
        // live case 2026-08-17, an untrusted "Main St & 1st Ave" → West Haven, CT would
        // otherwise have produced a spurious geo_violated=true.
        // Only PRECISE points become coordinates / audit inputs (a locality centroid may source
        // the timezone above but is not a doorstep).
        const round6 = (n) => Math.round(n * 1000000) / 1000000;
        const pickupPt = pickupPoint?.precise ? { lat: round6(pickupPoint.lat), lng: round6(pickupPoint.lng) } : null;
        const dropPt = dropoffPoint?.precise ? { lat: round6(dropoffPoint.lat), lng: round6(dropoffPoint.lng) } : null;
        if ((pickupPoint && !pickupPt) || (dropoffPoint && !dropPt)) {
          console.log(`[HOOKS] Area-level point(s) kept out of coords/audit: ${[pickupPoint && !pickupPt ? `pickup (${pickupPoint.trust})` : null, dropoffPoint && !dropPt ? `dropoff (${dropoffPoint.trust})` : null].filter(Boolean).join('; ')}`);
        }
        if (pickupPt || dropPt) {
          const geoAudit = (ruleset.avoid || []).length
            ? evaluateGeoRules(ruleset, { pickup: pickupPt, dropoff: dropPt })
            : null;
          const geoViolated = geoAudit?.some((r) => r.result === 'violated') ?? false;
          Object.assign(mergedParsedData, {
            geo_audit: geoAudit,
            geo_violated: geoViolated,
            geo_disagreement: geoAudit ? (geoViolated && dbDecision === 'ACCEPT') : null,
          });
        } else if (pickupAddr || dropoffAddr) {
          console.warn(`[HOOKS] No trusted point for either card address (pickup="${pickupAddr || ''}", dropoff="${dropoffAddr || ''}") — stored as text only`);
        }
        // Resolution provenance for every stored row (audit + analytics filters).
        Object.assign(mergedParsedData, {
          pickup_place_id: pickupPoint?.place_id ?? null,
          dropoff_place_id: dropoffPoint?.place_id ?? null,
          pickup_geo_via: pickupPoint?.via ?? null,       // 'geocode' | 'places' | null
          pickup_geo_trust: pickupPoint?.trust ?? null,   // 'exact' | 'exact_near' | 'card_city' | 'places_near' | null
          pickup_geo_corroboration: pickupPoint?.corroboration ?? null, // 'anchor' | 'other_address'
          pickup_geo_precise: pickupPoint ? pickupPoint.precise : null,
          pickup_anchor_distance_mi: pickupPoint?.distance_mi ?? null,
          dropoff_geo_via: dropoffPoint?.via ?? null,
          dropoff_geo_trust: dropoffPoint?.trust ?? null,
          dropoff_geo_corroboration: dropoffPoint?.corroboration ?? null,
          dropoff_geo_precise: dropoffPoint ? dropoffPoint.precise : null,
          dropoff_anchor_distance_mi: dropoffPoint?.distance_mi ?? null,
          anchor_source: geoBias ? (offerCoordinates ? 'gps' : 'snapshot') : null,
          anchor_age_hours: geoBias ? Math.round((geoBias.ageHours ?? 0) * 10) / 10 : null,
          pickup_partial_match: puGeo ? puGeo.partial_match : null,   // raw Geocoding flags
          dropoff_partial_match: drGeo ? drGeo.partial_match : null,
          pickup_location_type: puGeo?.location_type ?? null,          // ROOFTOP … APPROXIMATE (a route/locality centroid is not a doorstep)
          dropoff_location_type: drGeo?.location_type ?? null,
        });

        // 2026-02-28: INSERT with Phase 2 deep data (or Phase 1 fallback)
        // ai_model records which model actually provided the stored analysis
        const storeOnce = () => db.transaction(async (tx) => {
          if (sessionScope && requestHash) {
            const scopeWhere = sessionScope.kind === 'user'
              ? sql`user_id = ${userId}`
              : sql`device_id = ${deviceId} AND user_id IS NULL`;
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('offer_session'), hashtext(${`${sessionScope.kind}:${sessionScope.key}`}))`);

            const dupRes = await tx.execute(sql`
              SELECT id, created_at, (parsed_data_json->>'request_at')::bigint AS request_at FROM offer_intelligence
              WHERE ${scopeWhere}
                AND created_at > NOW() - make_interval(secs => ${STORAGE_LOOKBACK_SEC})
                AND parsed_data_json->>'request_hash' = ${requestHash}
                AND (parsed_data_json->>'request_at')::bigint > ${startTime - DEFAULT_DEDUP_TTL_MS}
              ORDER BY created_at DESC LIMIT 1`);
            const dupRow = dupRes.rows?.[0];
            if (dupRow) return { duplicateOf: dupRow.id, duplicateRequestAt: Number(dupRow.request_at) };

            const lastOfferResult = await tx.execute(sql`
              SELECT offer_session_id, offer_sequence_num, created_at
              FROM offer_intelligence
              WHERE ${scopeWhere}
              ORDER BY created_at DESC LIMIT 1`);
            const lastOffer = lastOfferResult.rows?.[0];
            if (lastOffer) {
              secondsSinceLast = Math.round((Date.now() - new Date(lastOffer.created_at).getTime()) / 1000);
              if (secondsSinceLast <= 1800 && lastOffer.offer_session_id) { // 30 min = same session
                offerSessionId = lastOffer.offer_session_id;
                offerSequenceNum = (lastOffer.offer_sequence_num || 0) + 1;
              }
            }
          }

          const inserted = await tx.insert(offer_intelligence).values({
            // clock_timestamp() = NOW at statement time, i.e. AFTER the advisory lock — the
            // default now() is transaction-BEGIN time, and a transaction that began first but
            // acquired the lock second would carry an OLDER created_at than the row sequenced
            // before it, so the next "last offer" read (ORDER BY created_at) could re-issue a
            // sequence number (review 2026-08-17).
            created_at: sql`clock_timestamp()`,
            device_id: deviceId,
            // 2026-07-03 (todo #10): identity + rules provenance. NULL user_id =
            // un-tokened legacy device; NULL ruleset_hash = defaults were applied.
            user_id: userId,
            ruleset_version: rulesetVersion,
            ruleset_hash: rulesetHash,

            // Implausible or conflicting extraction stores NO money columns. These
            // numbers are unverified, and every consumer that aggregates them (the hook's
            // avg_per_mile, the Coach's offer patterns) would inherit the poison. The full
            // extraction survives in parsed_data_json + raw_text for forensics; the columns
            // stay NULL so nothing can average a $163/mi that never existed.
            ...(storageQuarantined ? {
              price: null, per_mile: null, per_minute: null, hourly_rate: null, surge: null,
              advantage_pct: null, pickup_minutes: null, pickup_miles: null,
              ride_minutes: null, ride_miles: null, total_miles: null, total_minutes: null,
            } : {
            // Full-ride metrics from one normalized extraction bundle. Active-time
            // decision rates remain separate in parsed_data_json.
            price: storageNumbers.price,
            per_mile: storageNumbers.per_mile,
            per_minute: storageNumbers.per_minute,
            hourly_rate: toNum(preParsed?.hourly_rate),
            surge: toNum(preParsed?.surge ?? dbParsedData?.surge),
            advantage_pct: toNum(preParsed?.advantage_pct),
            pickup_minutes: storageNumbers.pickup_minutes,
            pickup_miles: storageNumbers.pickup_miles,
            ride_minutes: storageNumbers.ride_minutes,
            ride_miles: storageNumbers.ride_miles,
            total_miles: storageNumbers.total_miles,
            total_minutes: storageNumbers.total_minutes,
            }),
            product_type: phase1Result.product_type ?? dbParsedData?.product_type ?? null,
            platform,

            // Addresses (from AI parsing — regex doesn't extract these)
            pickup_address: dbParsedData?.pickup ?? null,
            dropoff_address: dbParsedData?.dropoff ?? null,

            // Driver location (6-decimal precision)
            driver_lat: lat,
            driver_lng: lng,
            coord_key: coordKeyValue,
            h3_index: h3Index,
            market,

            // Card addresses resolved above (trusted place_id + 6-decimal coords). 2026-08-17:
            // written in the INSERT (was a follow-up UPDATE) — the row is complete when pg_notify fires.
            pickup_lat: pickupPt?.lat ?? null,
            pickup_lng: pickupPt?.lng ?? null,
            dropoff_lat: dropPt?.lat ?? null,
            dropoff_lng: dropPt?.lng ?? null,
            geocoded_at: (pickupPt || dropPt) ? new Date() : null, // a TRUSTED point resolved (idx_oi_need_geocode stays true otherwise)

            // Temporal — 2026-04-16: now timezone-aware (was UTC)
            local_date: localDate,
            local_hour: localHour,
            day_of_week: dayOfWeek,
            day_part: dayPart,
            is_weekend: isWeekend,
            timezone: driverTimezone,

            // AI analysis — Phase 2 deep reasoning (or Phase 1 fallback)
            decision: dbDecision,
            decision_reasoning: dbReasoning,
            confidence_score: dbConfidence,
            ai_model: aiModelUsed,
            response_time_ms: responseTimeMs,

            // Sequence tracking
            offer_session_id: offerSessionId,
            offer_sequence_num: offerSequenceNum,
            seconds_since_last: secondsSinceLast,

            // Parse quality
            parse_confidence: preParsed?.parse_confidence ?? 'minimal',
            source,
            input_mode: image ? 'vision' : 'text',

            // Raw data preservation
            raw_text: text || `[Vision: ${Math.round((image?.length || 0) / 1024)}KB image]`,
            raw_ai_response: phase2RawText || phase1Response?.text || null,
            parsed_data_json: mergedParsedData,
          }).returning({ id: offer_intelligence.id });
          const insertedId = inserted?.[0]?.id ?? null;

          // SSE broadcast for web app. Issued INSIDE the transaction: Postgres delivers
          // NOTIFY at COMMIT, so the row is visible by the time the OffersCard refetches.
          // reasoning is unbounded model text and NOTIFY payloads are capped at 8000 bytes —
          // an oversize payload would now roll the INSERT back (same transaction). The card
          // only needs offer_id to refetch; the reasoning here is a preview.
          const notifyPayload = JSON.stringify({
            device_id: deviceId,
            user_id: userId,
            offer_id: insertedId,
            decision: dbDecision,
            reasoning: typeof dbReasoning === 'string' && dbReasoning.length > 1000 ? `${dbReasoning.slice(0, 1000)}…` : dbReasoning,
            price: storageQuarantined ? null : storageNumbers.price,
            per_mile: storageQuarantined ? null : storageNumbers.per_mile,
            platform,
            response_time_ms: responseTimeMs,
            ai_model: aiModelUsed,
          });
          await tx.execute(sql`SELECT pg_notify('offer_analyzed', ${notifyPayload})`);
          return { insertedId };
        });
        let stored;
        try {
          stored = await storeOnce();
        } catch (txErr) {
          if (!isTransientPgError(txErr)) throw txErr;
          console.warn(`[HOOKS] Phase 2 store hit transient ${txErr?.cause?.code ?? txErr?.code ?? 'connection'} error (${txErr?.cause?.message ?? txErr.message}) — retrying once on a fresh client (${deviceId}, ${requestHash ?? 'no-hash'})`);
          await new Promise((r) => setTimeout(r, 300));
          stored = await storeOnce();
        }

        if (stored.duplicateOf) {
          audit.record('storage_duplicate', { duplicate_of: stored.duplicateOf });
          console.log(`[HOOKS] Duplicate at storage: identical request already stored as offer ${stored.duplicateOf} (requests ${Math.round((startTime - stored.duplicateRequestAt) / 1000)}s apart) — no second row, no second notify`);
          return; // fire-and-forget scope
        }
        // storeOnce resolved after transaction commit. No success is logged before it.
        audit.record('committed', { offer_id: stored.insertedId });

        console.log(`[HOOKS] Saved: ${dbDecision} (Phase1: ${responseTimeMs}ms, Phase2: ${Date.now() - phase2Start}ms) — $${mergedParsedData?.price || '?'} / ${mergedParsedData?.total_miles || mergedParsedData?.miles || '?'}mi = $${perMileValue || '?'}/mi [ai_model: ${aiModelUsed}] [tz: ${driverTimezone} via ${timezoneSource}] [points: pickup=${pickupPoint?.via ?? 'none'} dropoff=${dropoffPoint?.via ?? 'none'}${mergedParsedData.geo_audit ? ` geo_violated=${mergedParsedData.geo_violated}` : ''}]`);

      } catch (err) {
        audit.record('store_failed', { reason_kind: 'storage_error' });
        console.error(`[HOOKS] Phase 2 background error (${deviceId}, user=${userId ?? 'none'}, ${source}, hash=${requestHash ?? 'none'}): ${err.message}${err?.cause?.message ? ` — cause: ${err.cause.message}` : ''}`);
      }
    })();

  } catch (error) {
    const responseTimeMs = Date.now() - startTime;
    console.error(`[HOOKS] Error (${responseTimeMs}ms):`, error.message);
    dedupClaim?.fail(error); // never replay a failure — the next identical request analyzes fresh
    if (error instanceof Phase1Timeout) {
      audit.record('error', { reason_kind: 'phase1_timeout', decision: 'NO DATA', http_status: 200 });
      return res.json({
        success: false, ...ruleReceipt, decision: 'NO DATA', reason_kind: 'phase1_timeout',
        reason: 'analysis timed out', timeout_stage: error.stage, voice: 'No data. Decide manually.',
        notification: 'NO DATA: analysis timed out', analyzed_at: new Date().toISOString(),
        response_time_ms: responseTimeMs, notices: [],
      });
    }
    audit.record('error', { reason_kind: 'analysis_error', http_status: 500 });
    res.status(500).json({
      success: false,
      personal_rules_verified: false, ruleset_version: null,
      analyzed_at: new Date().toISOString(),
      // 2026-04-16: TTS line for Siri — em-dash in notification doesn't speak well, so use period.
      voice: 'Analysis failed. Decide manually.',
      notification: 'Analysis failed — decide manually',
      error: error.message,
      response_time_ms: responseTimeMs,
      // 2026-04-15: Reason field present even on the failure path for shape
      // consistency with the success responses. Literal because terseReason is
      // unreachable here (the catch block can fire before it's computed).
      reason: 'analysis failed',
    });
  }
});

// GET /api/hooks/offer-history
// Recent offer analyses for the tokened driver (user-scoped since 2026-08-11)
router.get('/offer-history', offerHookLimiter, requireShortcutUser, async (req, res) => {
  try {
    const { limit = 20 } = req.query;
    const maxLimit = Math.min(parseInt(limit, 10) || 20, 100);

    const history = await db
      .select({
        id: offer_intelligence.id,
        price: offer_intelligence.price,
        per_mile: offer_intelligence.per_mile,
        total_miles: offer_intelligence.total_miles,
        total_minutes: offer_intelligence.total_minutes,
        pickup_minutes: offer_intelligence.pickup_minutes,
        pickup_miles: offer_intelligence.pickup_miles,
        ride_minutes: offer_intelligence.ride_minutes,
        ride_miles: offer_intelligence.ride_miles,
        pickup_address: offer_intelligence.pickup_address,
        dropoff_address: offer_intelligence.dropoff_address,
        product_type: offer_intelligence.product_type,
        platform: offer_intelligence.platform,
        surge: offer_intelligence.surge,
        decision: offer_intelligence.decision,
        decision_reasoning: offer_intelligence.decision_reasoning,
        confidence_score: offer_intelligence.confidence_score,
        ai_model: offer_intelligence.ai_model,        // 2026-06-11: surface the model that decided (telemetry verification)
        input_mode: offer_intelligence.input_mode,    // 2026-06-11: 'vision' | 'text'
        user_override: offer_intelligence.user_override,
        response_time_ms: offer_intelligence.response_time_ms,
        local_date: offer_intelligence.local_date,
        day_part: offer_intelligence.day_part,
        h3_index: offer_intelligence.h3_index,
        offer_session_id: offer_intelligence.offer_session_id,
        offer_sequence_num: offer_intelligence.offer_sequence_num,
        created_at: offer_intelligence.created_at,
      })
      .from(offer_intelligence)
      .where(sql`user_id = ${req.shortcutUserId} AND removed_at IS NULL`)
      .orderBy(sql`created_at DESC`)
      .limit(maxLimit);

    // 2026-02-15: Compute aggregate stats for algorithm learning.
    // 2026-07-03: `accepted`/`rejected` count the ANALYZER's decisions, not the
    // driver's actions (the three-decisions rule, OFFER_ANALYZER.md §3). The keys
    // stay for backward compatibility; analyzer_* aliases make the meaning
    // explicit, and driver-actual outcomes live in /api/offer-analyzer/offers.
    const stats = {
      total: history.length,
      accepted: history.filter(h => h.decision === 'ACCEPT').length,
      rejected: history.filter(h => h.decision === 'REJECT').length,
      analyzer_accepted: history.filter(h => h.decision === 'ACCEPT').length,
      analyzer_rejected: history.filter(h => h.decision === 'REJECT').length,
      no_data: history.filter(h => h.decision === 'NO DATA').length,
      avg_response_ms: history.length > 0
        ? Math.round(history.reduce((sum, h) => sum + (h.response_time_ms || 0), 0) / history.length)
        : 0,
      // 2026-08-26 (review): average only over rows that HAVE a rate. NO DATA rows (and
      // implausible parses, whose money columns are deliberately NULL) used to count as
      // $0.00/mi in the denominator and drag the average down.
      avg_per_mile: (() => {
        const rated = history.filter((h) => h.per_mile != null && Number.isFinite(Number(h.per_mile)));
        return rated.length ? Math.round(rated.reduce((sum, h) => sum + Number(h.per_mile), 0) / rated.length * 100) / 100 : 0;
      })(),
    };

    res.json({
      success: true,
      stats,
      offers: history,
    });

  } catch (error) {
    console.error('[hooks/offer-history] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/hooks/offer-override
// Driver disagreed with AI decision — record the override for training data
// (user-scoped since 2026-08-11: only the owning driver can override)
router.post('/offer-override', offerHookLimiter, requireShortcutUser, async (req, res) => {
  try {
    const { id, user_override } = req.body;

    if (!id || !user_override || !['ACCEPT', 'REJECT'].includes(user_override)) {
      return res.status(400).json({ error: 'Missing id or valid user_override (ACCEPT/REJECT)' });
    }

    const updated = await db.execute(
      sql`UPDATE offer_intelligence
          SET user_override = ${user_override}, updated_at = NOW()
          WHERE id = ${id} AND user_id = ${req.shortcutUserId}
          RETURNING id, decision, user_override`
    );

    if (updated.rows?.length === 0) {
      return res.status(404).json({ error: 'Offer not found or not owned by this driver' });
    }

    const record = updated.rows[0];
    console.log(`[hooks/offer-override] Override: AI said ${record.decision}, driver says ${user_override}`);

    res.json({
      success: true,
      original_decision: record.decision,
      user_override: record.user_override,
    });

  } catch (error) {
    console.error('[hooks/offer-override] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/hooks/offer-cleanup
// Batch delete test/duplicate entries from offer_intelligence
// (user-scoped since 2026-08-11: a device_id is not a credential)
router.post('/offer-cleanup', offerHookLimiter, requireShortcutUser, async (req, res) => {
  try {
    const { ids } = req.body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Missing ids array' });
    }

    if (ids.length > 50) {
      return res.status(400).json({ error: 'Max 50 IDs per request' });
    }

    const result = await db.execute(
      sql`DELETE FROM offer_intelligence WHERE id = ANY(${ids}) AND user_id = ${req.shortcutUserId} RETURNING id`
    );

    console.log(`[hooks/offer-cleanup] 🗑️ Deleted ${result.rows?.length || 0} of ${ids.length} requested`);

    res.json({
      success: true,
      deleted: result.rows?.length || 0,
      requested: ids.length,
    });

  } catch (error) {
    console.error('[hooks/offer-cleanup] Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

export default router;
