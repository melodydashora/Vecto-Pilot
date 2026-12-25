import { sql } from 'drizzle-orm';
import { db } from '../../db/drizzle.js';
import { sessionIsLive } from '../auth/session-policy.js';
import { prioritizeBriefingEvents } from '../events/briefing-event-priority.js';
import { getLocalDateString } from '../../../shared/dayparts.js';

// Read on each Coach question. A Strategy copy retains the original Briefing
// and points to its exact upstream generation. A separate Coach GPS fix must
// independently agree with that session, driver day and market.
export async function readCoachEventFollowup(source, briefing, userId, coach = null) {
  const kind = source?.permissions?.context_kind;
  if (!userId || source?.user_id !== userId || !['upstream', 'strategy_context'].includes(kind)) return null;
  const pinned = kind === 'strategy_context';
  const id = pinned ? source.permissions.context_source_snapshot_id : source.snapshot_id;
  const token = briefing?.source_record?.generation_token;
  if (!id || !token || briefing?.status !== 'complete' ||
      (pinned && source.permissions.context_source_generation_token !== token)) return null;
  const same = (left, right) => typeof left === 'string' && !!left.trim() &&
    typeof right === 'string' && left.trim().toLowerCase() === right.trim().toLowerCase();
  if (coach && (coach.user_id !== userId || coach.session_id !== source.session_id ||
      coach.timezone !== source.timezone || !same(coach.country, source.country) ||
      !(source.market && coach.market ? same(coach.market, source.market) :
        same(coach.city, source.city) && same(coach.state, source.state)))) return null;
  try {
    const today = getLocalDateString(new Date(), source.timezone);
    if (source.date !== today || (coach && coach.date !== today)) return null;
    const { rows } = await db.execute(sql`
      SELECT j.state, j.updated_at, j.result, u.session_id, u.last_active_at, u.session_start_at
      FROM briefing_event_followups j
      JOIN briefings b ON b.snapshot_id = j.snapshot_id AND b.generation_token = j.generation_token AND b.status = 'complete'
      JOIN snapshots s ON s.snapshot_id = j.snapshot_id AND s.permissions->>'context_kind' = 'upstream'
      JOIN users u ON u.user_id = s.user_id AND u.session_id = s.session_id
      JOIN snapshots active ON active.snapshot_id = u.current_snapshot_id
        AND active.user_id = u.user_id AND active.session_id = u.session_id
      WHERE j.snapshot_id = ${id} AND j.generation_token = ${token}
        AND u.user_id = ${userId} AND u.session_id = ${source.session_id} AND s.date = ${today}
        AND (active.snapshot_id = j.snapshot_id OR
          (active.permissions->>'context_kind' = 'strategy_context'
           AND active.permissions->>'context_source_snapshot_id' = j.snapshot_id::text
           AND active.permissions->>'context_source_generation_token' = j.generation_token::text))
    `);
    const row = rows[0];
    if (!row || !sessionIsLive(row) || row.state === 'superseded') return null;
    const state = ['queued', 'running', 'retry'].includes(row.state) ? 'pending' : row.state;
    const evidence = { state, source_snapshot_id: id, generation_token: token,
      updated_at: new Date(row.updated_at).toISOString(), timezone: source.timezone };
    if (state !== 'complete') return evidence;
    const items = prioritizeBriefingEvents(row.result.items, coach || source);
    const reason = items.length ? row.result.reason : row.result.reason || 'No verified event meets the location and demand criteria.';
    return { ...evidence, items, reason };
  } catch {
    return { state: 'read_failed', source_snapshot_id: id, generation_token: token };
  }
}
