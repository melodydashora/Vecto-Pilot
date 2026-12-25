import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createOfferAttemptAudit, observedOfferLabels, OFFER_AUDIT_MARKER, parseOfferAuditLine } from '../../server/lib/offers/attempt-audit.js';
import { createAuditReport } from '../../scripts/offer-analyzer-audit-report.mjs';
/* global process */

const requestId = '00000000-0000-4000-8000-000000000001';
const instanceId = '00000000-0000-4000-8000-000000000002';
const ownerId = '00000000-0000-4000-8000-000000000003';
const offerId = '00000000-0000-4000-8000-000000000004';
const otherRequest = '00000000-0000-4000-8000-000000000005';
function fixture(options = {}) {
  const lines = [];
  const audit = createOfferAttemptAudit({ write: line => lines.push(line), now: () => 0, requestId, instanceId, ...options });
  return { lines, audit };
}

test('allowlist excludes credentials, raw captures, arbitrary type/error text and spoofed identifiers', () => {
  const { audit, lines } = fixture();
  audit.set({
    text: 'PRIVATE OCR', image: 'PRIVATE IMAGE', token: 'SECRET TOKEN', latitude: 33.123456,
    product_type: 'PRIVATE ADDRESS', platform: 'SECRET TOKEN', offer_kind: 'ride',
    request_hash: 'SECRET HASH', owner_hash: 'SECRET OWNER', reason_kind: 'PRIVATE ERROR',
  });
  audit.record('result', { error: new Error('PRIVATE ERROR'), offer_id: 'PRIVATE ID' });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /PRIVATE|SECRET|33\.123456/);
  const row = parseOfferAuditLine(lines[0]);
  assert.equal(row.product_type, null);
  assert.equal(row.offer_kind, null);
  assert.equal(row.reason_kind, null);
  assert.equal(row.offer_id, null);
});

test('owned scope is derived from resolved UUID, never raw token or self-reported device', () => {
  const { audit, lines } = fixture();
  audit.owner(ownerId);
  audit.record('identity');
  assert.doesNotMatch(lines[0], new RegExp(ownerId));
  assert.match(parseOfferAuditLine(lines[0]).owner_hash, /^[a-f0-9]{64}$/);
  const other = fixture();
  other.audit.owner('secret-token'); other.audit.record('identity');
  assert.equal(parseOfferAuditLine(other.lines[0]).owner_hash, null);
});

test('canonical product mapping preserves evidence and unknown kinds stay unknown', () => {
  const { audit, lines } = fixture();
  audit.record('result', { product_type: 'Uber X Exclusive', platform: 'uber', offer_kind: 'ride' });
  audit.record('result', { product_type: 'Delivery Exclusive', offer_kind: 'delivery' });
  audit.record('result', { offer_kind: 'ride' });
  assert.equal(parseOfferAuditLine(lines[0]).product_type, 'UberX Exclusive');
  assert.equal(parseOfferAuditLine(lines[1]).offer_kind, 'delivery');
  assert.equal(parseOfferAuditLine(lines[2]).offer_kind, null);
});

test('OCR presentation hints preserve Reserve, Exclusive and Trip Radar without raw text or invented classification', () => {
  assert.deepEqual(observedOfferLabels('Comfort Reserve\n$41.79\n19 min (12.0 mi)\n49 mins (35.9 mi)\nMatch'), ['reserve', 'match']);
  assert.deepEqual(observedOfferLabels('Comfort\nExclusive\n$25.38\n8 min (2.5 mi)\nAccept'), ['exclusive']);
  assert.deepEqual(observedOfferLabels('Trip Radar\nUberX\n$4.59\n10 mins (3.9 mi)\nMatch'), ['match', 'trip_radar']);
  assert.deepEqual(observedOfferLabels('-- [1]: Comfort Reserve\n-- [2]: $41.79\n-- [3]: 19 min (12.0 mi)\n-- [4]: Match'), ['reserve', 'match']);
  assert.deepEqual(observedOfferLabels('[1]: UberX\n[2]: Exclusive\n[3]: $706\n[4]: 8 min (4.3 mi)'), ['exclusive']);
  assert.deepEqual(observedOfferLabels('-- [one]: UberX\n-- [two]: $6\n-- [three]: 8 min\n-- [four]: Match'), ['match']);
  assert.deepEqual(observedOfferLabels('PRIVATE chat: Reserve Exclusive Match\n$25.38\n8 min'), []);
  assert.deepEqual(observedOfferLabels('Comfort\nReserve Road\n$25.38\n8 min'), []);
  assert.deepEqual(observedOfferLabels('Comfort Reserve\nMatch'), []);
  assert.deepEqual(observedOfferLabels(null), []);
  const { audit, lines } = fixture();
  audit.observeText('Comfort Reserve\n$41.79\n19 min (12.0 mi)\nPRIVATE NAME\nMatch');
  audit.record('dedup_replay');
  assert.doesNotMatch(lines[0], /PRIVATE NAME|41\.79|12\.0/);
  const report = createAuditReport(); report.addLine(lines[0]);
  assert.equal(report.result().by_ocr_presentation_hint.reserve.memory_replays, 1);
  assert.equal(report.result().by_observed_type[0].product_type, null);
});

test('throwing sink, getters, or clock cannot interrupt the pipeline', () => {
  const failedSink = fixture({ write: () => { throw new Error('sink unavailable'); } });
  assert.doesNotThrow(() => failedSink.audit.record('result'));
  assert.doesNotThrow(() => failedSink.audit.set({ get product_type() { throw new Error('private'); } }));
  const failedClock = fixture({ now: () => { throw new Error('clock'); } });
  assert.doesNotThrow(() => failedClock.audit.record('received'));
});

test('correlation remains stable and event sequence advances without altering fields', () => {
  const { audit, lines } = fixture();
  audit.record('received'); audit.record('result');
  const rows = lines.map(parseOfferAuditLine);
  assert.equal(rows[0].request_id, rows[1].request_id);
  assert.deepEqual(rows.map(row => row.sequence), [1, 2]);
});

test('pretty and JSON logs decode identically; invalid or oversized audit records are rejected', () => {
  const { audit, lines } = fixture(); audit.record('received');
  const row = parseOfferAuditLine(lines[0]);
  assert.deepEqual(parseOfferAuditLine(`[HOOKS] ${lines[0]}`), row);
  assert.deepEqual(parseOfferAuditLine(JSON.stringify({ message: lines[0] })), row);
  assert.equal(parseOfferAuditLine(`${OFFER_AUDIT_MARKER}{bad`), null);
  assert.equal(parseOfferAuditLine('x'.repeat(65_537)), null);
  assert.equal(parseOfferAuditLine(`${OFFER_AUDIT_MARKER}${JSON.stringify({ ...row, schema_version: 2 })}`), null);
});

test('one request with several lifecycle lines counts once per metric; logger both mode does not double count', () => {
  const { audit, lines } = fixture();
  audit.record('received'); audit.owner(ownerId); audit.record('identity');
  audit.set({ product_type: 'UberX', platform: 'uber', offer_kind: 'ride' });
  audit.record('result', { decision: 'NO DATA', reason_kind: 'extraction_conflict' });
  audit.record('committed', { offer_id: offerId });
  const report = createAuditReport();
  for (const line of lines) { report.addLine(line); report.addLine(JSON.stringify({ message: line })); }
  const result = report.result();
  assert.equal(result.observed_attempts, 1);
  assert.equal(result.handler_received, 1);
  assert.equal(result.analyzed_attempts, 1);
  assert.equal(result.committed_attempts, 1);
  assert.equal(result.distinct_committed_row_ids, 1);
  assert.equal(result.duplicate_log_lines, lines.length);
  assert.equal(result.by_observed_type[0].no_data_results, 1);
});

test('replay classification stays unknown and storage duplicates do not count as committed rows', () => {
  const first = fixture(); first.audit.record('received'); first.audit.record('dedup_replay');
  const second = fixture({ requestId: otherRequest }); second.audit.record('received');
  second.audit.record('result', { product_type: 'Delivery', offer_kind: 'delivery' });
  second.audit.record('storage_duplicate', { duplicate_of: offerId });
  const report = createAuditReport(); [...first.lines, ...second.lines].forEach(line => report.addLine(line));
  const result = report.result();
  assert.equal(result.memory_replays, 1);
  assert.equal(result.storage_duplicates, 1);
  assert.equal(result.distinct_committed_row_ids, 0);
  assert.equal(result.attempts_with_unknown_type, 1);
  assert.equal(result.by_observed_type.find(row => row.product_type === null).memory_replays, 1);
});

test('receipt and terminal gaps and process restarts remain visible', () => {
  const a = fixture(); a.audit.record('received'); a.audit.record('result');
  const b = fixture({ instanceId: ownerId }); b.audit.record('store_failed');
  const report = createAuditReport(); [...a.lines, ...b.lines].forEach(line => report.addLine(line));
  const result = report.result();
  assert.equal(result.process_instances, 2);
  assert.equal(result.observed_attempts, 2);
  assert.equal(result.attempts_without_received_event, 1);
  assert.equal(result.attempts_without_terminal_event, 1);
  assert.equal(result.observed_window.completeness, 'unverified');
});

test('late identity metadata scopes the entire attempt without losing its initial receipt', () => {
  const a = fixture(); a.audit.record('received'); a.audit.owner(ownerId); a.audit.record('identity'); a.audit.record('skipped');
  const b = fixture({ requestId: otherRequest }); b.audit.record('received');
  const ownerHash = parseOfferAuditLine(a.lines[1]).owner_hash;
  const report = createAuditReport({ ownerHash }); [...a.lines, ...b.lines].forEach(line => report.addLine(line));
  assert.equal(report.result().observed_attempts, 1);
  assert.equal(report.result().handler_received, 1);
});

test('conflicts and bounded overflow are counted rather than silently treated as complete evidence', () => {
  const a = fixture(); a.audit.record('received');
  const b = fixture({ requestId: otherRequest }); b.audit.record('received');
  const conflict = { ...parseOfferAuditLine(a.lines[0]), event: 'committed' };
  const report = createAuditReport({ maxAttempts: 1 });
  report.addLine(a.lines[0]); report.addLine(`${OFFER_AUDIT_MARKER}${JSON.stringify(conflict)}`);
  report.addLine(b.lines[0]); report.addLine(`${OFFER_AUDIT_MARKER}{bad`);
  const result = report.result();
  assert.equal(result.conflicting_log_events, 1);
  assert.equal(result.overflow_lines, 1);
  assert.equal(result.invalid_audit_lines, 1);
  assert.equal(result.committed_attempts, 0);
});

test('CLI reads stdin offline and emits only aggregate results; failure does not disclose private paths', () => {
  const { audit, lines } = fixture(); audit.record('received'); audit.record('skipped');
  const script = new URL('../../scripts/offer-analyzer-audit-report.mjs', import.meta.url);
  const run = spawnSync(process.execPath, [script.pathname, '-'], { input: lines.join('\n'), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).handler_received, 1);
  assert.doesNotMatch(run.stdout, new RegExp(requestId));
  const failure = spawnSync(process.execPath, [script.pathname, '/private-missing-SECRET-FILE'], { encoding: 'utf8' });
  assert.equal(failure.status, 1);
  assert.doesNotMatch(failure.stderr, /SECRET-FILE/);
});
