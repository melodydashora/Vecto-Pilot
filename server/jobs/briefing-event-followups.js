import { sql } from 'drizzle-orm';
import { db } from '../db/drizzle.js';
import { MainRunAdmissionError, withCurrentMainRun } from '../lib/main-run-admission.js';
import { fetchEventsForBriefing } from '../lib/briefing/pipelines/events.js';
import { briefingLog, OP } from '../logger/workflow.js';
import { getLocalDateString } from '../../shared/dayparts.js';

const MAX_ATTEMPTS = 2;
const SEARCH_BUDGET_MS = 7 * 60_000;

// A claim lasts longer than the cancellable discovery budget. No transaction
// or database connection is held during provider calls. A crashed instance
// leaves one reclaimable row; a late response cannot finish a newer attempt.
async function claim() {
  const { rows } = await db.execute(sql`
    WITH due AS (
      SELECT snapshot_id, generation_token FROM briefing_event_followups
      WHERE state IN ('queued','retry','running') AND available_at <= now()
      ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE briefing_event_followups j
    SET state = 'running', attempt = j.attempt + 1, updated_at = now(),
        available_at = now() + interval '8 minutes'
    FROM due WHERE j.snapshot_id = due.snapshot_id AND j.generation_token = due.generation_token
    RETURNING j.snapshot_id, j.generation_token, j.attempt
  `);
  return rows[0];
}

function finish(tx, job, state, result = null) {
  return tx.execute(sql`
    UPDATE briefing_event_followups SET state = ${state}, result = ${JSON.stringify(result)}::jsonb,
      updated_at = now(), available_at = now() + interval '30 seconds'
    WHERE snapshot_id = ${job.snapshot_id} AND generation_token = ${job.generation_token}
      AND state = 'running' AND attempt = ${job.attempt}
  `);
}

function currentSource(job, callback) {
  return withCurrentMainRun(job.snapshot_id, async (tx, source) => {
    const { rows } = await tx.execute(sql`
      SELECT 1 FROM briefings WHERE snapshot_id = ${job.snapshot_id}
        AND generation_token = ${job.generation_token} AND status = 'complete'
    `);
    if (source.context_kind !== 'upstream' || !rows.length ||
        source.date !== getLocalDateString(new Date(), source.timezone)) {
      throw new MainRunAdmissionError(409, 'context_superseded', 'The saved event context is no longer current.');
    }
    return callback(tx, source);
  }, { allowUpstream: true });
}

export async function runNextEventFollowup() {
  const job = await claim();
  if (!job) return false;
  try {
    const snapshot = await currentSource(job, (_tx, source) => source);
    if (job.attempt > MAX_ATTEMPTS) {
      await finish(db, job, 'failed');
      return true;
    }
    const result = await fetchEventsForBriefing({
      snapshot, followup: true, signal: AbortSignal.timeout(SEARCH_BUDGET_MS),
    });
    await currentSource(job, tx => finish(tx, job, 'complete', result));
  } catch (error) {
    const state = error instanceof MainRunAdmissionError ? 'superseded'
      : job.attempt < MAX_ATTEMPTS ? 'retry' : 'failed';
    await finish(db, job, state);
    if (state !== 'superseded') briefingLog.warn(2, `Event follow-up attempt ${job.attempt}: ${state}`, OP.AI);
  }
  return true;
}

// Every API instance can recover work on startup, including autoscale instances.
// The periodic read only drains existing jobs and cannot schedule new searches.
export function startEventFollowups() {
  let active = 0;
  const drain = async () => {
    if (active >= 2) return;
    active++;
    try {
      while (await runNextEventFollowup()) { /* drain the next due claim */ }
    } catch {
      briefingLog.warn(2, 'Could not check saved event follow-ups. Will retry.', OP.DB);
    } finally { active--; }
  };
  void drain();
  const timer = setInterval(drain, 5_000);
  timer.unref();
  return () => clearInterval(timer);
}
