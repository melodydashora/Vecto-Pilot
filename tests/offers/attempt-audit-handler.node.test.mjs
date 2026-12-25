// Execute the actual router callback with isolated provider/DB/router fakes.
// Run: node --experimental-vm-modules --test tests/offers/attempt-audit*.node.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import crypto from 'node:crypto';
import * as auditModule from '../../server/lib/offers/attempt-audit.js';
import * as dedupModule from '../../server/lib/offers/request-dedup.js';
import { classifyOfferCapture, selectPhoneCapture } from '../../server/lib/offers/capture-kind.js';
import { createPhase1Budget, Phase1Timeout } from '../../server/lib/offers/phase1-budget.js';
import { offerFeedback } from '../../server/lib/offers/offer-feedback.js';
import { offerServiceForProduct } from '../../shared/driver-services.js';
/* global Buffer, setTimeout, clearTimeout, AbortController, AbortSignal, setImmediate */

const OWNER = '00000000-0000-4000-8000-000000000003';
const OFFER = '00000000-0000-4000-8000-000000000004';
const body = { text: 'synthetic offer, never sent to a provider', shortcut_token: 'synthetic-secret', device_id: 'synthetic-device' };
const hookURL = new URL('../../server/api/hooks/analyze-offer.js', import.meta.url);

async function harness(options = {}) {
  let handler;
  const auditLines = [], calls = [], inserted = [];
  const router = { post(path, ...handlers) { if (path === '/analyze-offer') handler = handlers.at(-1); }, get() {} };
  const result = {
    decision: options.noData ? 'NO DATA' : 'REJECT', reason: options.noData ? 'no data' : 'low',
    reason_kind: options.share ? 'share' : options.noData ? 'no_data' : 'low', tier: 'standard', platform: 'uber',
    product_type: options.noData ? null : 'UberX', offer_kind: 'ride',
    price: 12, pickup_miles: 1, pickup_minutes: 2, ride_miles: 5, ride_minutes: 15,
    total_miles: 6, total_minutes: 17, per_mile: 2, decision_per_mile: 2,
    decision_miles: 6, decision_minutes: 17, extraction_conflicts: [], confidence: 90,
  };
  const sql = (parts, ...values) => ({ text: parts.join('?'), values });
  const db = {
    execute: async () => ({ rows: options.noTimezone ? [] : [{ timezone: 'UTC' }] }),
    transaction: async fn => {
      if (options.storageError) throw new Error('PRIVATE DATABASE ERROR');
      return fn({
        execute: async query => ({ rows: options.storageDuplicate && query.text.includes('request_hash') ? [{ id: OFFER, request_at: Date.now() }] : [] }),
        insert: () => ({ values: row => ({ returning: async () => { inserted.push(row); return [{ id: OFFER }]; } }) }),
      });
    },
  };
  const multer = () => ({ array: () => () => {} }); multer.memoryStorage = () => ({});
  const symbols = {
    Router: () => router, db, sql, offer_intelligence: { id: 'id' },
    classifyOfferCapture, selectPhoneCapture, createPhase1Budget, Phase1Timeout,
    offerFeedback, offerServiceForProduct,
    callModel: async role => { calls.push(role); return { success: true, text: '{}', model: 'synthetic-model' }; },
    getRoleConfig: () => ({ model: 'synthetic-model' }),
    parseOfferText: () => ({ ...result, parse_confidence: 'full', platform_hint: 'uber' }),
    formatPerMileForVoice: () => 'two dollars per mile',
    normalizeOfferBody: value => {
      if (options.analysisError) throw new Error('PRIVATE INPUT ERROR');
      return { body: value, remapped: [] };
    },
    normalizeShortcutSystem: () => null,
    downscaleOfferImage: async () => { throw new Error('unexpected image work'); },
    parseModelJson: () => ({ ok: true, value: { ...result, parsed_data: { ...result } } }),
    adjudicatePhase1: () => ({ ...result }), mergePhase1Extraction: () => ({ ...result }),
    normalizeOfferPlatform: value => ['uber', 'lyft'].includes(value) ? value : null,
    normalizePhase1Model: value => value,
    offerNumber: value => value == null ? null : Number(value),
    buildPhase1Prompt: () => '', buildPhase1VisionPrompt: () => '', buildPhase2Prompt: () => '',
    evaluateGeoRules: () => [], classifyTier: () => 'standard', checkSanity: () => ({ ok: true, problems: [] }),
    NOTICE_LABELS: {}, DEFAULT_RULESET: {},
    resolveRuleset: async token => {
      if (options.rulesTimeout) throw new Phase1Timeout('rules');
      if (options.rulesUnavailable) return { ruleset: null, userId: null };
      return { ruleset: { global: {}, share: {}, avoid: [] }, userId: token ? OWNER : null,
        version: 1, hash: 'synthetic-rules', selectedServices: ['economy'] };
    },
    geocodeEventAddress: async () => { throw new Error('unexpected geocode'); },
    usableOfferAddress: () => null, resolveCardPoints: async () => ({ pickup: null, dropoff: null }),
    resolvePlaceByTextSearch: async () => { throw new Error('unexpected Places'); },
    haversineDistanceMiles: () => 0,
    getDayPartKey: () => 'morning', getLocalHour: () => 9, getLocalDow: () => 6,
    getLocalDateString: () => '2026-10-17', coordsKey: () => null,
    normalizeCoordinates: () => null, latLngToCell: () => null,
    resolveTimezoneFromCoords: async () => { throw new Error('unexpected timezone API'); },
    offerHookLimiter: () => {},
    ...dedupModule, ...auditModule,
    tagLog: (_tags, line) => {
      if (options.logError) throw new Error('synthetic sink failure');
      auditLines.push(line);
    },
  };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, Buffer,
    setTimeout, clearTimeout, AbortController, AbortSignal,
  });
  const module = new vm.SourceTextModule(await readFile(hookURL, 'utf8'), { context });
  // Reuse the named test doubles across imports. Creating the same large
  // synthetic export table for every dependency crashes the Node 20 VM.
  function stub(exports) {
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  }
  const named = stub(symbols);
  const defaults = { 'node:crypto': stub({ default: crypto }), multer: stub({ default: multer }) };
  await module.link(specifier => defaults[specifier] ?? named);
  await module.evaluate();
  return {
    auditLines, calls, inserted,
    async request(payload = body) {
      let status = 200, response;
      const req = { body: payload, query: {}, ip: 'synthetic-ip', get: () => undefined };
      const res = { status(value) { status = value; return this; }, json(value) { response = value; return this; } };
      await handler(req, res);
      for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
      return { status, body: response };
    },
    events() { return auditLines.map(auditModule.parseOfferAuditLine).map(row => row.event); },
  };
}

test('actual hook records commit after its response, and replay creates neither model work nor another row', async () => {
  const h = await harness();
  const first = await h.request();
  assert.equal(first.body.decision, 'REJECT');
  assert.match(first.body.voice, /^Reject\./);
  assert.equal(h.inserted.length, 1);
  assert.deepEqual(h.calls, ['OFFER_ANALYZER_DEEP']);
  assert.deepEqual(h.events(), ['received', 'identity', 'result', 'committed']);
  const second = await h.request();
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.voice, first.body.voice);
  assert.equal(second.body.analyzed_at, first.body.analyzed_at);
  assert.equal(h.inserted.length, 1);
  assert.deepEqual(h.calls, ['OFFER_ANALYZER_DEEP']);
  assert.deepEqual(h.events().slice(4), ['received', 'identity', 'dedup_replay']);
  const replay = auditModule.parseOfferAuditLine(h.auditLines.at(-1));
  assert.equal(replay.product_type, null);
  assert.equal(replay.offer_kind, null);
});

test('NO DATA, missing payload and unresolved personal rules are visible without fake storage', async () => {
  const h = await harness({ noData: true });
  const response = await h.request();
  assert.equal(response.body.decision, 'NO DATA');
  assert.deepEqual(h.events(), ['received', 'identity', 'result', 'skipped']);
  assert.equal(h.inserted.length, 0);
  const invalid = await harness();
  assert.equal((await invalid.request({})).status, 400);
  assert.deepEqual(invalid.events(), ['received', 'error']);
  const rules = await harness({ rulesUnavailable: true });
  assert.equal((await rules.request()).body.personal_rules_verified, false);
  assert.deepEqual(rules.events(), ['received', 'identity', 'error']);
  assert.equal(rules.calls.length, 0);
});

test('storage duplicate, missing timezone and failed transaction are separate from committed rows', async () => {
  for (const [options, terminal, reason] of [
    [{ storageDuplicate: true }, 'storage_duplicate', null],
    [{ noTimezone: true }, 'store_failed', 'timezone_unavailable'],
    [{ storageError: true }, 'store_failed', 'storage_error'],
  ]) {
    const h = await harness(options);
    assert.equal((await h.request()).body.decision, 'REJECT');
    assert.equal(h.events().at(-1), terminal);
    assert.equal(h.events().includes('committed'), false);
    assert.equal(h.inserted.length, 0);
    const row = auditModule.parseOfferAuditLine(h.auditLines.at(-1));
    assert.equal(row.reason_kind, reason);
    if (terminal === 'storage_duplicate') assert.equal(row.duplicate_of, OFFER);
  }
});

test('audit sink failure leaves the actual response and storage path unchanged', async () => {
  const h = await harness({ logError: true });
  const result = await h.request();
  assert.equal(result.body.decision, 'REJECT');
  assert.match(result.body.voice, /^Reject\./);
  assert.equal(h.inserted.length, 1);
  assert.equal(h.auditLines.length, 0);
});

test('capture skips, anonymous Share and deadline errors end the attempt with the actual HTTP status', async () => {
  for (const [options, payload, event, kind, status] of [
    [{}, { text: ['one', 'two'] }, 'error', 'ambiguous_capture', 400],
    [{}, { text: 'Photo Library' }, 'skipped', 'gallery', 200],
    [{ share: true }, { text: 'UberX Share' }, 'skipped', 'anonymous_share', 200],
    [{ rulesTimeout: true }, body, 'error', 'phase1_timeout', 200],
  ]) {
    const h = await harness(options);
    const response = await h.request(payload);
    const last = auditModule.parseOfferAuditLine(h.auditLines.at(-1));
    assert.equal(response.status, status);
    assert.equal(last.http_status, status);
    assert.equal(last.event, event);
    assert.equal(last.reason_kind, kind);
    assert.equal(response.body.decision, options.share ? 'REJECT' : 'NO DATA');
    assert.equal(h.calls.length, 0);
    assert.equal(h.inserted.length, 0);
  }
});

test('analysis failure is classified without putting the exception text into audit logs', async () => {
  const h = await harness({ analysisError: true });
  assert.equal((await h.request()).status, 500);
  assert.deepEqual(h.events(), ['received', 'error']);
  assert.doesNotMatch(h.auditLines.join('\n'), /PRIVATE|synthetic-secret|synthetic-device/);
});
