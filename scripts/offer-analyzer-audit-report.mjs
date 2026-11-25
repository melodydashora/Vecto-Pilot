#!/usr/bin/env node
// Offline, read-only summary of explicitly exported diagnostic logs.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { OFFER_AUDIT_MARKER, parseOfferAuditLine } from '../server/lib/offers/attempt-audit.js';
/* global process */

const TERMINAL = new Set(['dedup_replay', 'skipped', 'committed', 'storage_duplicate', 'store_failed', 'error']);
const METRICS = {
  handler_received: 'received', analyzed_attempts: 'result', memory_replays: 'dedup_replay',
  failed_join_attempts: 'dedup_retry', dedup_gate_errors: 'dedup_error',
  intentional_skips: 'skipped', committed_attempts: 'committed',
  storage_duplicates: 'storage_duplicate', storage_failures: 'store_failed', request_errors: 'error',
};

export function createAuditReport({ maxAttempts = 10_000, ownerHash = null } = {}) {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100_000) throw new Error('Invalid attempt limit');
  if (ownerHash !== null && !/^[a-f0-9]{64}$/.test(ownerHash)) throw new Error('Invalid owner hash');
  const attempts = new Map();
  let invalid = 0, ignored = 0, duplicates = 0, conflicts = 0, overflow = 0;
  return {
    addLine(line) {
      const row = parseOfferAuditLine(line);
      if (!row) {
        if (line.includes(OFFER_AUDIT_MARKER)) invalid += 1;
        else ignored += 1;
        return;
      }
      const key = `${row.instance_id}:${row.request_id}`;
      let attempt = attempts.get(key);
      if (!attempt) {
        if (attempts.size >= maxAttempts) { overflow += 1; return; }
        attempt = { rows: new Map(), events: new Set(), owners: new Set(), types: new Map(), decisions: new Set(), reasons: new Set(), offers: new Set(), hints: new Set(), at: [] };
        attempts.set(key, attempt);
      }
      const serialized = JSON.stringify(row);
      if (attempt.rows.has(row.sequence)) {
        if (attempt.rows.get(row.sequence) === serialized) duplicates += 1;
        else conflicts += 1;
        return;
      }
      // A request has a bounded lifecycle. Refuse malformed/unbounded imported logs.
      if (attempt.rows.size >= 32) { overflow += 1; return; }
      attempt.rows.set(row.sequence, serialized);
      attempt.events.add(row.event);
      if (row.owner_hash) attempt.owners.add(row.owner_hash);
      if (row.product_type) {
        const type = { platform: row.platform, product_type: row.product_type, offer_kind: row.offer_kind };
        attempt.types.set(JSON.stringify(type), type);
      }
      if (row.event === 'result' && row.decision) attempt.decisions.add(row.decision);
      if (row.reason_kind) attempt.reasons.add(row.reason_kind);
      if (row.event === 'committed' && row.offer_id) attempt.offers.add(row.offer_id);
      for (const hint of row.presentation_hints) attempt.hints.add(hint);
      attempt.at.push(row.at);
    },
    result() {
      const counts = Object.fromEntries(Object.keys(METRICS).map(key => [key, 0]));
      const instances = new Set(), storedIds = new Set(), types = new Map(), reasons = new Map();
      const hints = {};
      let missingReceipt = 0, unresolved = 0, observed = 0, unknownType = 0, typeConflicts = 0, ownerConflicts = 0;
      let start = null, end = null;
      for (const [key, attempt] of attempts) {
        if (ownerHash && (attempt.owners.size !== 1 || !attempt.owners.has(ownerHash))) continue;
        observed += 1;
        instances.add(key.split(':')[0]);
        if (attempt.owners.size > 1) ownerConflicts += 1;
        for (const [metric, event] of Object.entries(METRICS)) if (attempt.events.has(event)) counts[metric] += 1;
        if (!attempt.events.has('received')) missingReceipt += 1;
        if (![...attempt.events].some(event => TERMINAL.has(event))) unresolved += 1;
        for (const id of attempt.offers) storedIds.add(id);
        for (const at of attempt.at) { if (!start || at < start) start = at; if (!end || at > end) end = at; }
        if (attempt.types.size > 1) typeConflicts += 1;
        const type = attempt.types.size === 1 ? [...attempt.types.values()][0] : { platform: null, product_type: null, offer_kind: null };
        if (!type.product_type) unknownType += 1;
        const typeKey = JSON.stringify(type);
        if (!types.has(typeKey)) types.set(typeKey, { ...type, attempts: 0, no_data_results: 0, memory_replays: 0, storage_duplicates: 0 });
        const group = types.get(typeKey);
        group.attempts += 1;
        if (attempt.decisions.has('NO DATA')) group.no_data_results += 1;
        if (attempt.events.has('dedup_replay')) group.memory_replays += 1;
        if (attempt.events.has('storage_duplicate')) group.storage_duplicates += 1;
        for (const reason of attempt.reasons) reasons.set(reason, (reasons.get(reason) || 0) + 1);
        for (const hint of attempt.hints) {
          hints[hint] ??= { attempts: 0, memory_replays: 0, storage_duplicates: 0 };
          hints[hint].attempts += 1;
          if (attempt.events.has('dedup_replay')) hints[hint].memory_replays += 1;
          if (attempt.events.has('storage_duplicate')) hints[hint].storage_duplicates += 1;
        }
      }
      return {
        schema_version: 1, scope: ownerHash ? 'selected_owner' : 'supplied_log_all_owners',
        observed_window: { first_event_at: start, last_event_at: end, completeness: 'unverified' },
        process_instances: instances.size, observed_attempts: observed, ...counts,
        distinct_committed_row_ids: storedIds.size, attempts_without_received_event: missingReceipt,
        attempts_without_terminal_event: unresolved, attempts_with_unknown_type: unknownType,
        attempts_with_conflicting_types: typeConflicts, attempts_with_conflicting_owners: ownerConflicts,
        duplicate_log_lines: duplicates, conflicting_log_events: conflicts,
        invalid_audit_lines: invalid, ignored_other_lines: ignored, overflow_lines: overflow,
        by_observed_type: [...types.values()], by_reason: Object.fromEntries(reasons), by_ocr_presentation_hint: hints,
        caveats: [
          'Counts describe the supplied logs, not all requests, all captures, or unique real-world offers.',
          'Receipt begins after upload parsing and rate limiting. Missing, quiet, rotated or undelivered logs cannot be counted.',
          'Multiple lifecycle events count once per request within each metric; metrics overlap and must not be added together.',
          'Memory replays have no new extraction; their type stays unknown. Similar content is not proof of one offer.',
          'OCR presentation hints are bounded observed words, not verified offer types or outcomes; missing hints do not prove absence, and categories can overlap.',
          'No terminal event can mean pending work, log loss or a process stop; it is not proof of a lost offer.',
          'Process IDs separate workers/restarts. Saved row IDs describe analyses; rules changes can reanalyze one offer.',
          'Invalid, conflicting or overflow lines make the supplied window incomplete. Owner filtering cannot assign unresolved identities.',
        ],
      };
    },
  };
}

async function main(args) {
  const ownerIndex = args.indexOf('--owner-hash');
  const ownerHash = ownerIndex >= 0 ? args[ownerIndex + 1] : null;
  const rest = ownerIndex >= 0 ? args.filter((_, index) => index !== ownerIndex && index !== ownerIndex + 1) : args;
  if (rest.length !== 1 || !rest[0] || (rest[0].startsWith('-') && rest[0] !== '-') || (ownerIndex >= 0 && !ownerHash)) {
    throw new Error('Usage: node scripts/offer-analyzer-audit-report.mjs LOGFILE|- [--owner-hash SHA256]');
  }
  const report = createAuditReport({ ownerHash });
  const input = rest[0] === '-' ? process.stdin : createReadStream(rest[0]);
  for await (const line of createInterface({ input, crlfDelay: Infinity })) report.addLine(line);
  process.stdout.write(`${JSON.stringify(report.result(), null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    // File paths and log content may be private; do not echo either on failure.
    process.stderr.write('Could not read audit logs or arguments. Usage: node scripts/offer-analyzer-audit-report.mjs LOGFILE|- [--owner-hash SHA256]\n');
    process.exitCode = 1;
  });
}
