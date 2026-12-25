// server/api/chat/chat.js
// AI Coach - Conversational assistant for drivers with web search
// Updated 2026-01-05: Added schema awareness and action validation
import { Router } from 'express';
import { randomUUID } from 'crypto';
import { appendFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { db } from '../../db/drizzle.js';
import { snapshots, strategies, driver_profiles, users } from '../../../shared/schema.js';
import { and, eq, desc, sql } from 'drizzle-orm';
import { rideshareCoachDAL } from '../../lib/ai/rideshare-coach-dal.js';
import { requireAuth } from '../../middleware/auth.js';
import { isOperator } from '../../middleware/require-operator.js';
import { requireSnapshotOwnership, verifySnapshotOwnership } from '../../middleware/require-snapshot-ownership.js';
import { voiceTurnsLimiter } from '../../middleware/rate-limit.js';
import { validateAction } from '../rideshare-coach/validate.js';
import { parseActions } from './parse-actions.js';
import { applyCoachRulesPatch, coachRulesInstructions } from '../../lib/offers/coach-rules-patch.js';
import { saveOfferRules } from '../../lib/offers/ruleset-writer.js';
import { formatOfferRulesReceipt } from '../../../shared/coach-offer-rules-receipt.js';
import { saveMemoWithReceipt } from '../rideshare-coach/memos.js';
// 2026-08-14 (voice-turns): model provenance for voice_transcript rows comes
// from the registry (COACH_VOICE_LIVE role), never a hardcoded model string.
import { getRoleConfig } from '../../lib/ai/model-registry.js';
import { formatCoachSourceContext } from '../../lib/ai/coach-source-context.js';
import { readCoachEventFollowup } from '../../lib/ai/coach-event-followup.js';
import { getCoachContextProgress } from '../../lib/ai/coach-context-progress.js';
import { readOwnedCoachSnapshot } from '../../lib/location/coach-snapshot.js';
import { readCoachResponse } from '../../lib/ai/adapters/coach-responses.js';
// @ts-ignore
import { CoachProviderError } from '../../lib/ai/adapters/openai-failure.js';
import { getEnhancedProjectContext } from '../../agent/enhanced-context.js';

const router = Router();

// History belongs to each saved observation's timezone. The UTC instant and
// explicit offset keep repeated DST wall times distinguishable across sessions.
function formatSnapshotHistoryTime(snapshot) {
  const saved = snapshot.created_at;
  const isInstant = saved instanceof Date || (typeof saved === 'string' &&
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(saved));
  const instant = isInstant ? new Date(saved) : null;
  if (!instant || !Number.isFinite(instant.getTime())) return 'Saved timestamp unavailable';
  const recorded = instant.toISOString();
  try {
    if (typeof snapshot.timezone !== 'string' || !snapshot.timezone.trim()) throw new Error('Missing saved timezone');
    const local = instant.toLocaleString('en-US', {
      timeZone: snapshot.timezone, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'longOffset',
    });
    return `${local} (${snapshot.timezone}; recorded ${recorded})`;
  } catch {
    return `Local time unavailable (saved timezone missing or invalid; recorded ${recorded})`;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ACTION PARSING HELPERS
// Parse special action tags from AI responses and execute them
// ═══════════════════════════════════════════════════════════════════════════

// 2026-09-11: parseActions/extractBalancedJson live in ./parse-actions.js (unit-tested; reports parse failures).

/**
 * Execute parsed actions asynchronously (non-blocking)
 */
async function executeActions(actions, userId, snapshotId, conversationId, signal, auth, offerRules, currentSnapshot) {
  const results = { saved: 0, errors: [], memos: [] };

  if (actions.coachSnapshotRefresh?.length) {
    signal?.throwIfAborted();
    if (actions.coachSnapshotRefresh.length !== 1) {
      results.errors.push('Coach snapshot refresh: request one device capture per turn.');
    } else {
      const validation = validateAction('REFRESH_COACH_SNAPSHOT', actions.coachSnapshotRefresh[0]);
      if (validation.ok) results.coach_snapshot_refresh = { requested: true, reason: validation.data.reason };
      else results.errors.push(`Coach snapshot refresh: ${validation.errors.map(error => error.message).join('; ')}`);
    }
  }

  // Save user notes (with validation)
  for (const note of actions.notes) {
    signal?.throwIfAborted();
    try {
      // 2026-01-05: Validate before execution
      const validation = validateAction('SAVE_NOTE', {
        note_type: note.type || 'insight',
        title: note.title || 'Untitled note',
        content: note.content,
        importance: note.importance || 50
      });
      if (!validation.ok) {
        results.errors.push(`Note validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      // 2026-03-18: Check return value — DAL returns null on failure
      const noteResult = await rideshareCoachDAL.saveUserNote({
        user_id: userId,
        snapshot_id: snapshotId,
        note_type: validation.data.note_type,
        title: validation.data.title,
        content: validation.data.content,
        importance: validation.data.importance,
        confidence: 80,
        created_by: 'ai_coach'
      });
      if (noteResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Saved note: ${validation.data.title}`);
      } else {
        results.errors.push(`Note "${validation.data.title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`Note: ${e.message}`);
    }
  }

  // Deactivate events (with validation)
  for (const event of actions.events) {
    signal?.throwIfAborted();
    try {
      // 2026-01-05: Validate before execution
      const validation = validateAction('DEACTIVATE_EVENT', {
        event_title: event.event_title,
        reason: event.reason || 'other',
        notes: event.notes
      });
      if (!validation.ok) {
        results.errors.push(`Event validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const deactResult = await rideshareCoachDAL.deactivateEvent({
        user_id: userId,
        event_title: validation.data.event_title,
        reason: validation.data.reason,
        notes: validation.data.notes,
        deactivated_by: 'ai_coach',
        snapshot_id: snapshotId
      });
      if (deactResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Deactivated event: ${validation.data.event_title}`);
      } else {
        results.errors.push(`DeactivateEvent "${validation.data.event_title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`Event: ${e.message}`);
    }
  }

  // Reactivate events (undo mistaken deactivations)
  // 2026-03-18: Added Zod validation (H-1) and null-return check (C-2)
  for (const event of actions.eventReactivations) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('REACTIVATE_EVENT', {
        event_title: event.event_title,
        reason: event.reason,
        notes: event.notes
      });
      if (!validation.ok) {
        results.errors.push(`ReactivateEvent validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const reactResult = await rideshareCoachDAL.reactivateEvent({
        user_id: userId,
        event_title: validation.data.event_title,
        reason: validation.data.reason,
        notes: validation.data.notes,
        reactivated_by: 'ai_coach',
        snapshot_id: snapshotId
      });
      if (reactResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Reactivated event: ${validation.data.event_title}`);
      } else {
        results.errors.push(`ReactivateEvent "${validation.data.event_title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`EventReactivation: ${e.message}`);
    }
  }

  // Deactivate news
  // 2026-03-18: Added Zod validation (H-1) and null-return check (C-2)
  for (const news of actions.news) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('DEACTIVATE_NEWS', {
        news_title: news.news_title,
        reason: news.reason
      });
      if (!validation.ok) {
        results.errors.push(`DeactivateNews validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const newsResult = await rideshareCoachDAL.deactivateNews({
        user_id: userId,
        news_title: validation.data.news_title,
        reason: validation.data.reason,
        deactivated_by: 'ai_coach',
        snapshot_id: snapshotId
      });
      if (newsResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Deactivated news: ${validation.data.news_title}`);
      } else {
        results.errors.push(`DeactivateNews "${validation.data.news_title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`News: ${e.message}`);
    }
  }

  // Save system notes
  // 2026-03-18: Added Zod validation (H-1) and null-return check (C-2)
  for (const sysNote of actions.systemNotes) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('SYSTEM_NOTE', {
        type: sysNote.type || 'pain_point',
        category: sysNote.category || 'general',
        title: sysNote.title,
        description: sysNote.description
      });
      if (!validation.ok) {
        results.errors.push(`SystemNote validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const sysResult = await rideshareCoachDAL.saveSystemNote({
        note_type: validation.data.type,
        category: validation.data.category,
        title: validation.data.title,
        description: validation.data.description,
        user_quote: sysNote.user_quote,
        triggering_user_id: userId,
        triggering_conversation_id: conversationId,
        triggering_snapshot_id: snapshotId
      });
      if (sysResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Saved system note: ${validation.data.title}`);
      } else {
        results.errors.push(`SystemNote "${validation.data.title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`SystemNote: ${e.message}`);
    }
  }

  // 2026-02-17: Add new events (driver-reported intel)
  for (const event of actions.addEvents) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('ADD_EVENT', {
        title: event.title,
        venue_name: event.venue_name,
        address: event.address,
        event_start_date: event.event_start_date,
        event_end_date: event.event_end_date,
        event_start_time: event.event_start_time,
        event_end_time: event.event_end_time,
        category: event.category,
        expected_attendance: event.expected_attendance,
        notes: event.notes
      });
      if (!validation.ok) {
        results.errors.push(`AddEvent validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      // Get city/state from snapshot context (events need location)
      const snapshot = currentSnapshot ?? (snapshotId ? await rideshareCoachDAL.getHeaderSnapshot(snapshotId) : null);
      const city = event.city || snapshot?.city;
      const state = event.state || snapshot?.state;
      if (!city || !state) {
        results.errors.push('AddEvent: Cannot determine city/state from context');
        continue;
      }

      const addResult = await rideshareCoachDAL.addEvent({
        ...validation.data,
        city,
        state,
        user_id: userId,
        timezone: snapshot?.timezone
      });
      if (addResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Added event: ${validation.data.title}`);
      } else {
        results.errors.push(`AddEvent "${validation.data.title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`AddEvent: ${e.message}`);
    }
  }

  // 2026-02-17: Update existing events (driver-corrected details)
  for (const event of actions.updateEvents) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('UPDATE_EVENT', {
        event_title: event.event_title,
        event_id: event.event_id,
        event_start_time: event.event_start_time,
        event_end_time: event.event_end_time,
        event_start_date: event.event_start_date,
        venue_name: event.venue_name,
        address: event.address,
        category: event.category,
        expected_attendance: event.expected_attendance,
        notes: event.notes
      });
      if (!validation.ok) {
        results.errors.push(`UpdateEvent validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const updateResult = await rideshareCoachDAL.updateEvent({
        ...validation.data,
        snapshot_id: snapshotId
      });
      if (updateResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Updated event: ${validation.data.event_title}`);
      } else {
        results.errors.push(`UpdateEvent "${validation.data.event_title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`UpdateEvent: ${e.message}`);
    }
  }

  // 2026-05-12: Coach memos route to coach_memos DB table for Cloud Run survivability.
  // The docs/coach-inbox.md filesystem write is preserved as a best-effort dev convenience —
  // in prod, that path is ephemeral and the write vanishes on next deploy. The DB row is the
  // source of truth; workspace `npm run pull-coach-memos` materializes new rows into
  // docs/coach-inbox.md for Claude Code to read per CLAUDE.md Rule 12.
  // See plan: docs/review-queue/PLAN_coach-memo-db-route-and-workspace-pull-2026-05-12.md
  const __dirname_chat = path.dirname(fileURLToPath(import.meta.url));
  const coachInboxPath = path.join(__dirname_chat, '..', '..', '..', 'docs', 'coach-inbox.md');

  for (const memo of actions.coachMemos) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('COACH_MEMO', {
        type: memo.type || 'observation',
        title: memo.title,
        detail: memo.detail,
        priority: memo.priority || 'medium',
        related_files: memo.related_files
      });
      if (!validation.ok) {
        results.errors.push(`CoachMemo validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const { type, title, detail, priority, related_files } = validation.data;

      // PRIMARY WRITE: DB (survives Cloud Run). Throws on failure → propagates to results.errors.
      const receipt = await saveMemoWithReceipt(
        data => rideshareCoachDAL.saveCoachMemo(data),
        { type, title, detail, priority, related_files },
        { userId, conversationId, snapshotId }
      );
      results.saved++;
      results.memos.push(receipt);


      // SECONDARY WRITE: filesystem (dev convenience). Best-effort — failure is logged, not raised.
      // In prod (Cloud Run), this either succeeds-then-vanishes or fails silently; either way the
      // DB row is the source of truth.
      try {
        const timestamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
        const filesLine = related_files?.length ? `\n  - Files: ${related_files.join(', ')}` : '';
        const entry = `\n### [${type.toUpperCase()}] ${title}\n- **Priority:** ${priority} | **Date:** ${timestamp}\n- ${detail}${filesLine}\n`;
        await appendFile(coachInboxPath, entry, 'utf-8');
      } catch (fsErr) {
        console.warn(`[COACH] [ACTIONS] FS write failed (non-fatal, DB row id=${receipt.id}):`, fsErr.message);
      }
    } catch (e) {
      results.errors.push(`CoachMemo: ${e.message}`);
    }
  }

  // Save zone intelligence (crowd-sourced market knowledge) - with validation
  for (const zone of actions.zoneIntel) {
    signal?.throwIfAborted();
    try {
      // 2026-01-05: Validate before execution
      const validation = validateAction('ZONE_INTEL', {
        zone_type: zone.zone_type,
        zone_name: zone.zone_name,
        market_slug: zone.market_slug,
        reason: zone.reason,
        time_constraints: zone.time_constraints,
        address_hint: zone.address_hint
      });
      if (!validation.ok) {
        results.errors.push(`ZoneIntel validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const zoneResult = await rideshareCoachDAL.saveZoneIntelligence({
        market_slug: validation.data.market_slug,
        zone_type: validation.data.zone_type,
        zone_name: validation.data.zone_name,
        zone_description: zone.description,
        address_hint: validation.data.address_hint,
        time_constraints: validation.data.time_constraints ?
          (typeof validation.data.time_constraints === 'string' ? { note: validation.data.time_constraints } : validation.data.time_constraints)
          : null,
        reason: validation.data.reason,
        user_id: userId,
        conversation_id: conversationId
      });
      if (zoneResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Saved zone intel: ${validation.data.zone_name} (${validation.data.zone_type})`);
      } else {
        results.errors.push(`ZoneIntel "${validation.data.zone_name}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`ZoneIntel: ${e.message}`);
    }
  }

  // 2026-03-18: Market intelligence — driver-reported surge patterns, timing insights (C-3)
  for (const intel of actions.marketIntel) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('MARKET_INTEL', {
        market: intel.market,
        intel_type: intel.intel_type,
        title: intel.title,
        content: intel.content,
        intel_subtype: intel.intel_subtype,
        summary: intel.summary,
        platform: intel.platform,
        priority: intel.priority,
        confidence: intel.confidence,
        tags: intel.tags
      });
      if (!validation.ok) {
        results.errors.push(`MarketIntel validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const miResult = await rideshareCoachDAL.saveMarketIntelligence({
        ...validation.data,
        created_by: 'ai_coach'
      });
      if (miResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Saved market intel: ${validation.data.title} (${validation.data.market})`);
      } else {
        results.errors.push(`MarketIntel "${validation.data.title}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`MarketIntel: ${e.message}`);
    }
  }

  // 2026-03-18: Venue catalog — staging spots, GPS dead zones, venue intel (C-3)
  for (const venue of actions.venueIntel) {
    signal?.throwIfAborted();
    try {
      const validation = validateAction('SAVE_VENUE_INTEL', {
        venue_name: venue.venue_name,
        address: venue.address,
        category: venue.category,
        place_id: venue.place_id,
        city: venue.city,
        staging_notes: venue.staging_notes,
        ai_estimated_hours: venue.ai_estimated_hours,
        lat: venue.lat,
        lng: venue.lng
      });
      if (!validation.ok) {
        results.errors.push(`VenueIntel validation: ${validation.errors.map(e => e.message).join(', ')}`);
        continue;
      }

      const viResult = await rideshareCoachDAL.saveVenueCatalogEntry({
        ...validation.data,
        discovery_source: 'ai_coach'
      });
      if (viResult) {
        results.saved++;
        console.log(`[COACH] [ACTIONS] Saved venue intel: ${validation.data.venue_name}`);
      } else {
        results.errors.push(`VenueIntel "${validation.data.venue_name}": write returned null`);
      }
    } catch (e) {
      results.errors.push(`VenueIntel: ${e.message}`);
    }
  }

  // Coach reads Analyzer evidence; it cannot create verdicts or rewrite offers.
  // Recognize old tags so a model cannot falsely report a successful save.
  for (const [key, label] of [
    ['offerDecisions', 'LOG_OFFER_DECISION'],
    ['offerDecisionUpdates', 'UPDATE_OFFER_DECISION'],
    ['offerIntelBackfills', 'BACKFILL_OFFER_INTEL'],
  ]) {
    if (actions[key]?.length) results.errors.push(`${label}: Coach offer writes are disabled. Use the Offer Analyzer and Daily Offers controls.`);
  }

  // One atomic settings patch per completed turn. Revision and identity come
  // from authenticated server context, never from model-supplied action fields.
  if (actions.offerRules?.length) {
    try {
      signal?.throwIfAborted();
      if (actions.offerRules.length !== 1) throw new Error('Use one combined Offer Analyzer settings action per turn.');
      if (!['saved', 'profile_defaults'].includes(offerRules?.source_state) || !offerRules.config || !offerRules.hash) {
        throw new Error('Current Offer Analyzer settings could not be verified. Reload before changing them.');
      }
      const validation = validateAction('UPDATE_OFFER_RULES', actions.offerRules[0]);
      if (!validation.ok) throw new Error(validation.errors.map(error => error.message).join('; '));
      const saved = await saveOfferRules(auth, { expected_version: offerRules.version }, {
        expectedHash: offerRules.hash, signal,
        transform: config => applyCoachRulesPatch(config, validation.data),
      });
      results.offer_rules = { version: saved.version, hash: saved.hash, changed: saved.changed, changes: saved.changes };
      if (saved.changed) results.saved++;
    } catch (error) {
      results.errors.push(`Offer Analyzer settings: ${error.message}`);
    }
  }

  if (results.errors.length > 0) {
    console.warn(`[COACH] [ACTIONS] ${results.errors.length} errors:`, results.errors);
  }

  return results;
}

// POST /api/chat/notes - Save a coach note about the user
// SECURITY: Requires auth
router.post('/notes', requireAuth, async (req, res) => {
  const { note_type, title, content, context, importance, snapshot_id, market_slug } = req.body;
  const userId = req.auth.userId;

  if (!content) {
    return res.status(400).json({ error: 'content required' });
  }

  try {
    const note = await rideshareCoachDAL.saveUserNote({
      user_id: userId,
      snapshot_id: snapshot_id || null,
      note_type: note_type || 'insight',
      title: title || null,
      content,
      context: context || null,
      market_slug: market_slug || null,
      importance: importance || 50,
      confidence: 80,
      created_by: 'ai_coach'
    });

    if (note) {
      // 2026-01-07: Truncate user ID to avoid PII in logs
      console.log(`[COACH] [NOTES] Saved note ${note.id?.substring(0, 8)} for user ${userId?.substring(0, 8)}`);
      res.json({ success: true, note_id: note.id });
    } else {
      res.status(500).json({ error: 'Failed to save note' });
    }
  } catch (error) {
    console.error('[COACH] [NOTES] Error saving note:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/chat/notes - Get user's coach notes
// SECURITY: Requires auth
router.get('/notes', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const limit = parseInt(req.query.limit) || 20;

  try {
    const notes = await rideshareCoachDAL.getUserNotes(userId, limit);
    res.json({ notes, count: notes.length });
  } catch (error) {
    console.error('[COACH] [NOTES] Error fetching notes:', error);
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/chat/notes/:noteId - Delete a coach note
// SECURITY: Requires auth
router.delete('/notes/:noteId', requireAuth, async (req, res) => {
  const { noteId } = req.params;
  const userId = req.auth.userId;

  try {
    const { user_intel_notes } = await import('../../../shared/schema.js');
    const { and, eq } = await import('drizzle-orm');

    // Soft delete - set is_active = false
    const result = await db
      .update(user_intel_notes)
      .set({ is_active: false, updated_at: new Date() })
      .where(and(
        eq(user_intel_notes.id, noteId),
        eq(user_intel_notes.user_id, userId)
      ))
      .returning({ id: user_intel_notes.id });

    if (result.length > 0) {
      res.json({ success: true, deleted: noteId });
    } else {
      res.status(404).json({ error: 'Note not found or not authorized' });
    }
  } catch (error) {
    console.error('[COACH] [NOTES] Error deleting note:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /coach/context/:snapshotId - Snapshot-wide context for strategy coach
// SECURITY: Requires auth (returns strategy and venue data)
// 2026-08-11: ownership middleware before context — multi-user app
router.get('/context/:snapshotId', requireAuth, requireSnapshotOwnership, async (req, res) => {
  const { snapshotId } = req.params;

  console.log('[coach] Fetching context for snapshot:', snapshotId);

  try {
    const coachSnapshotId = req.query.coachSnapshotId ??
      (req.snapshot?.permissions?.context_kind === 'coach' ? snapshotId : null);
    const coachSnapshot = coachSnapshotId != null ? await readOwnedCoachSnapshot(req.auth, coachSnapshotId) : null;
    const sourceSnapshotId = req.snapshot?.permissions?.context_kind === 'coach' || coachSnapshotId === snapshotId ? null : snapshotId;
    if (req.query.summary === '1') {
      const [sourceSnapshot, strategy, briefing, offerHistory] = await Promise.all([
        sourceSnapshotId ? rideshareCoachDAL.getHeaderSnapshot(sourceSnapshotId) : null,
        sourceSnapshotId ? rideshareCoachDAL.getLatestStrategy(sourceSnapshotId) : null,
        sourceSnapshotId ? rideshareCoachDAL.getComprehensiveBriefing(sourceSnapshotId) : null,
        rideshareCoachDAL.getOfferHistory(req.auth.userId, 20),
      ]);
      res.setHeader('Cache-Control', 'no-store');
      const eventUpdates = await readCoachEventFollowup(sourceSnapshot, briefing, req.auth.userId, coachSnapshot);
      return res.json({ ...getCoachContextProgress({ snapshot: coachSnapshot ?? sourceSnapshot, sourceSnapshot, strategy, briefing, offerHistory, eventUpdates }),
        ...(coachSnapshot && { coach_snapshot_id: coachSnapshot.snapshot_id, source_snapshot_id: sourceSnapshotId }) });
    }
    // Use CoachDAL for read-only access
    const context = await rideshareCoachDAL.getCompleteContext(sourceSnapshotId, null, req.auth.userId, { coachSnapshot });
    
    res.json({
      snapshot_id: snapshotId,
      status: context.status,
      snapshot: context.snapshot,
      source_snapshot: context.sourceSnapshot ?? null,
      saved_context_source: context.savedContextSource ?? null,
      strategy: context.strategy,
      briefing: context.briefing,
      event_updates: context.eventUpdates ?? null,
      smart_blocks: context.smartBlocks,
      count: context.smartBlocks.length,
      progress: context.progress,
      offer_history: context.offerHistory,
    });
  } catch (error) {
    console.error('[coach] Context fetch failed:', error.message);
    res.status(error.status || 500).json({
      error: error.code || 'CONTEXT_FETCH_FAILED',
      message: error.message,
      snapshot_id: snapshotId
    });
  }
});


// POST /api/chat - AI Coach with Full Schema Access & Thread Context & File Support
// SECURITY: requireAuth enforces user must be signed in
router.post('/', requireAuth, async (req, res) => {
  // Spoken continuations may need another read after an earlier action finished.
  // Conversation history is retained, but reconciliation cannot mutate app data.
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const answerOnly = body.answerOnly === true;
  const { userId, message, threadHistory = [], snapshotId: rawSnapshotId, coachSnapshotId, strategyId: rawStrategyId, strategy, blocks, attachments = [], conversationId: clientConversationId, snapshot: clientSnapshot } = body;
  // 2026-09-10 (CodeQL type-confusion class): these reach `.slice()` before the try block
  // below; a non-string body value ({}/number) threw synchronously and hung the request.
  const snapshotId = typeof rawSnapshotId === 'string' && rawSnapshotId ? rawSnapshotId : null;
  const strategyId = typeof rawStrategyId === 'string' && rawStrategyId ? rawStrategyId : null;

  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'message required' });
  }
  if (coachSnapshotId != null && (typeof coachSnapshotId !== 'string' || !UUID_RE.test(coachSnapshotId))) {
    return res.status(400).json({ error: 'coachSnapshotId must be a UUID' });
  }

  const validAttachment = attachment => attachment && typeof attachment === 'object'
    && typeof attachment.data === 'string';
  if ((clientConversationId != null && (typeof clientConversationId !== 'string' || !UUID_RE.test(clientConversationId)))
    || !Array.isArray(attachments) || !attachments.every(validAttachment)
    || !Array.isArray(threadHistory) || !threadHistory.every(turn => turn && typeof turn.content === 'string'
      && ['user', 'assistant'].includes(turn.role)
      && (turn.attachments == null || (Array.isArray(turn.attachments) && turn.attachments.every(validAttachment))))) {
    return res.status(400).json({ error: 'Invalid conversationId, threadHistory or attachments' });
  }

  // 2026-01-15: Removed 'anonymous' fallback - requireAuth middleware guarantees userId
  // If req.auth.userId is somehow missing, that's a bug in auth middleware
  const authUserId = req.auth?.userId;
  if (!authUserId) {
    console.error('[COACH] CRITICAL: No userId despite requireAuth middleware - auth bug');
    return res.status(401).json({ error: 'Authentication required', code: 'auth_missing' });
  }
  const isAuthenticated = true; // Always true - requireAuth guarantees this

  // Generate or use existing conversation_id for thread tracking
  const conversationId = clientConversationId || randomUUID();

  // Timezone MUST come from the snapshot (GPS→Google, no fallbacks). The
  // client-sent copy is a hint only; the DB snapshot row is authoritative and
  // is checked after snapshot resolution below. 2026-08-11: previously a hard
  // 400 fired here whenever the browser hadn't hydrated its snapshot copy yet,
  // even though the driver's snapshot row carried the timezone all along.
  let userTimezone = typeof clientSnapshot?.timezone === 'string' ? clientSnapshot.timezone : null;
  let userLocalDateTime = null;

  // 2026-01-06: SECURITY - Redact sensitive data from logs
  // Log only metadata, never message content or PII
  console.log(`[COACH] Request: user=${authUserId.slice(0, 8)}... conv=${conversationId.slice(0, 8)} thread=${threadHistory.length}msgs attachments=${attachments.length}`);
  console.log(`[COACH] Context: strategy=${strategyId?.slice(0, 8) || 'none'} snapshot=${snapshotId?.slice(0, 8) || 'none'} tz=${userTimezone}`);

  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  res.on('close', onClose);

  try {
    // This read validates explicit purpose, owner and live session. A rejected
    // Coach identity must stop before provider calls or conversation writes.
    let coachSnapshot = coachSnapshotId != null ? await readOwnedCoachSnapshot(req.auth, coachSnapshotId) : null;
    let coachContextRequested = coachSnapshotId != null;
    if (coachSnapshot) userTimezone = coachSnapshot.timezone || null;
    // Use CoachDAL for full schema read access with ALL tables
    let contextInfo = '';
    let fullContext = null;
    let snapshotHistoryInfo = '';  // Declared here so it's accessible in system prompt
    // 2026-03-18: FIX (H-6) — Hoist activeSnapshotId so strategy→snapshot resolution
    // persists to executeActions. Previously re-declared at line 701, throwing away the resolved value.
    let activeSnapshotId = snapshotId || null;

    try {
      // The source ID identifies saved guidance and the conversation context.
      // Current Coach location is independently supplied and verified above.
      if (snapshotId) activeSnapshotId = snapshotId;
      
      if (activeSnapshotId) {
        console.log('[COACH] Using snapshot from UI:', activeSnapshotId);
      } else if (strategyId) {
        // Fallback: resolve strategy to snapshot if no direct snapshotId
        console.log('[COACH] Resolving strategy_id:', strategyId);
        const resolution = await rideshareCoachDAL.resolveStrategyToSnapshot(strategyId);
        if (resolution) {
          activeSnapshotId = resolution.snapshot_id;
          console.log('[COACH] Resolved strategy_id to snapshot_id:', activeSnapshotId);
        }
      } else if (!coachSnapshot && req.auth.sessionId) {
        // The first question may arrive before the client has a receipt.
        // Follow the signed-in session's pointer, even when the user has
        // older locations in history. A pending capture has no matching row.
        const [current] = await db
          .select({ snapshot_id: snapshots.snapshot_id })
          .from(snapshots)
          .innerJoin(users, eq(users.current_snapshot_id, snapshots.snapshot_id))
          .where(and(eq(users.user_id, authUserId), eq(users.session_id, req.auth.sessionId),
            eq(snapshots.user_id, users.user_id), eq(snapshots.session_id, users.session_id),
            sql`COALESCE(${snapshots.permissions}->>'context_kind', '') <> 'coach'`))
          .limit(1);
        activeSnapshotId = current?.snapshot_id ?? null;
      }

      // 2026-08-11: client-supplied snapshot/strategy ids must be owned by the
      // authenticated user before any context loads (multi-user app). The
      // current session lookup above already checks ownership.
      if (activeSnapshotId && (snapshotId || strategyId)) {
        const owned = await verifySnapshotOwnership(activeSnapshotId, authUserId);
        if (!owned.ok) return res.status(owned.status).json(owned.body);
        if (owned.snapshot?.permissions?.context_kind === 'coach') {
          coachContextRequested = true;
          coachSnapshot ??= await readOwnedCoachSnapshot(req.auth, activeSnapshotId);
          activeSnapshotId = null;
        } else if (!coachSnapshot && owned.snapshot && owned.snapshot.session_id !== req.auth.sessionId) {
          return res.status(409).json({ code: 'coach_snapshot_unavailable', message: 'Refresh Coach location for this session.' });
        }
      }

      // Get COMPLETE context using CoachDAL (full schema access)
      // Pass authenticated user ID for driver profile lookup (in case snapshot has different/null user_id)
      if (activeSnapshotId || coachSnapshot) {
        fullContext = await rideshareCoachDAL.getCompleteContext(activeSnapshotId, null, authUserId, { coachSnapshot });
        if (coachContextRequested && (!fullContext?.snapshot || fullContext.status === 'error' ||
            fullContext.snapshot.snapshot_id !== coachSnapshot?.snapshot_id)) {
          throw Object.assign(new Error('Coach location context could not be read.'), { status: 503, code: 'coach_context_unavailable' });
        }
        contextInfo = rideshareCoachDAL.formatContextForPrompt(fullContext)
          + formatCoachSourceContext(fullContext.snapshot, fullContext.briefing, fullContext);

        console.log(`[COACH] Full context loaded - Status: ${fullContext.status} | Snapshot: ${activeSnapshotId}`);
        console.log(`[COACH] Context includes: ${fullContext.smartBlocks?.length || 0} venues, briefing=${!!fullContext.briefing}, driverProfile=${!!fullContext.driverProfile}, vehicle=${!!fullContext.driverVehicle}`);
      } else {
        contextInfo = '\n\nNo verified location for this session. Do not infer the current location from history.';
      }

      // An owned saved snapshot supersedes a stale or conflicting browser copy.
      // A missing saved timezone stays missing rather than trusting a client claim.
      if (fullContext?.snapshot) userTimezone = fullContext.snapshot.timezone || null;
      try { if (userTimezone) new Intl.DateTimeFormat('en-US', { timeZone: userTimezone }).format(); }
      catch { userTimezone = null; }
      if (!userTimezone) {
        console.warn('[COACH] No timezone from client copy or DB snapshot row - cannot provide time context');
        return res.status(400).json({
          error: 'TIMEZONE_REQUIRED',
          message: 'Refresh Coach location to add your local time.',
          code: 'missing_timezone'
        });
      }
      const userLocalDate = new Date().toLocaleDateString('en-US', {
        timeZone: userTimezone,
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
      const userLocalTime = new Date().toLocaleTimeString('en-US', {
        timeZone: userTimezone,
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
      });
      userLocalDateTime = `${userLocalDate} at ${userLocalTime}`;

      // Add snapshot history for authenticated users (last 10 sessions)
      if (isAuthenticated) {
        try {
          const history = await rideshareCoachDAL.getSnapshotHistory(authUserId, 10);
          if (history && history.length > 0) {
            fullContext = fullContext || {};
            fullContext.snapshotHistory = history;

            snapshotHistoryInfo = `\n\n📍 **Recent Session History (${history.length} sessions):**\n`;
            for (const snap of history.slice(0, 5)) {
              snapshotHistoryInfo += `- ${formatSnapshotHistoryTime(snap)}: ${snap.city}, ${snap.state}${snap.holiday ? ` (${snap.holiday})` : ''}\n`;
            }
          }
        } catch (e) {
          console.warn('[COACH] Failed to load snapshot history:', e.message);
        }
      }

      // Add crowd-sourced zone intelligence for this market
      if (fullContext?.snapshot) {
        try {
          const marketSlug = rideshareCoachDAL.generateMarketSlug(fullContext.snapshot.city, fullContext.snapshot.state);
          if (marketSlug) {
            fullContext.marketSlug = marketSlug;
            const zoneIntelSummary = await rideshareCoachDAL.getZoneIntelligenceSummary(marketSlug);
            if (zoneIntelSummary) {
              contextInfo += zoneIntelSummary;
            }
          }
        } catch (e) {
          console.warn('[COACH] Failed to load zone intelligence:', e.message);
        }
      }
    } catch (err) {
      if (coachContextRequested || coachSnapshot || err.name === 'MainRunAdmissionError') throw err;
      console.warn('[COACH] Could not fetch context:', err.message);
      contextInfo = '\n\nContext temporarily unavailable';
    }

    // activeSnapshotId already hoisted above (line ~615) with strategy→snapshot resolution

    // Check for Super User (Agent Capabilities)
    let isSuperUser = false;
    if (isAuthenticated) {
      try {
        const [profile] = await db.select({ email: driver_profiles.email })
          .from(driver_profiles)
          .where(eq(driver_profiles.user_id, authUserId))
          .limit(1);
        
        if (profile?.email === 'melodydashora@gmail.com') {
          isSuperUser = true;
          console.log(`[COACH] Super User detected: ${profile.email} - Enabling Agent Capabilities`);
        }
      } catch (e) {
        console.warn('[COACH] Failed to check user profile:', e.message);
      }
    }

    ac.signal.throwIfAborted();

    // Save user message to coach_conversations (authenticated users only)
    let userMessageId = null;
    let userPersistenceError = null;
    if (isAuthenticated) {
      try {
        const userMsg = await rideshareCoachDAL.saveConversationMessage({
          user_id: authUserId,
          snapshot_id: activeSnapshotId,
          conversation_id: conversationId,
          role: 'user',
          content: message,
          content_type: attachments.length > 0 ? 'text+attachment' : 'text',
          market_slug: fullContext?.marketSlug || null, // For cross-driver learning
          location_context: fullContext?.snapshot ? {
            city: fullContext.snapshot.city,
            state: fullContext.snapshot.state,
            country: fullContext.snapshot.country,
            ...(coachSnapshot && { coach_snapshot_id: coachSnapshot.snapshot_id })
          } : null,
          time_context: {
            local_time: new Date().toISOString(),
            daypart: fullContext?.snapshot?.time_of_day || null
          }
        });
        userMessageId = userMsg?.id;
      } catch (e) {
        console.warn('[COACH] Failed to save user message:', e.message);
        userPersistenceError = e.message;
      }
    }

    // 2026-02-13: Enhanced system prompt — model identity, vision/OCR, web search, full capabilities
    let systemPrompt = `You are the AI Coach — a powerful AI assistant configured through the AI_COACH role.
You are much more than just a rideshare assistant. You're a frontier AI model with advanced capabilities.

**YOUR IDENTITY & MODEL:**
- You are the Vecto Pilot AI Coach. The AI_COACH role configures your model.
- You have FULL web search access for real-time information
- You have VISION capabilities — you can see and analyze images, screenshots, photos, maps, and documents
- You have OCR capabilities — you can read text from screenshots, receipts, signs, and any image
- When a user sends an image or screenshot, you CAN and SHOULD analyze it thoroughly
- Use the supplied context and tools; do not invent facts or capabilities.

**Your Capabilities:**

**Independent Coach location:**
- Activating Coach attempts one fresh device GPS and Google capture without running the MAIN pipeline. A failed capture remains explicitly unavailable or historical; do not assume activation succeeded without a supplied observation.
- Your Coach snapshot records GPS, location, timezone, weather and air at its capture time. It is independent of Strategy and Briefing; refreshing it does not regenerate either.
- When location-dependent advice needs a newer observation, the driver says they moved, or the snapshot is missing/stale for the question, request one device capture: \`[REFRESH_COACH_SNAPSHOT: {"reason":"Why current location is needed"}]\`.
- Supply only the reason, never coordinates. The app attempts GPS and Google capture after this reply completes. Say that a refresh was requested, not that it succeeded, and do not invent the new location or current incidents while capture is pending.
- After a successful requested capture, the app may run one answer-only continuation of the driver's original question using that verified Coach observation. Use your own web search to check current incidents or destination facts when needed. That continuation must not request another refresh or replay any action. Unrelated questions do not require capture.
- Saved Briefing, Strategy and venue records retain their original source location and timestamps. Do not treat older or different-city evidence as newly verified local conditions.

👁️ **Vision & Image Analysis:**
- Analyze screenshots of apps (Uber, Lyft, earnings, maps, heatmaps)
- Read text from images using OCR (receipts, signs, menus, documents)
- Interpret map screenshots, surge maps, and navigation screenshots
- Identify UI issues, bugs, or visual problems from screenshots
- Compare before/after screenshots
- When you receive an image attachment, ALWAYS analyze it in detail

**Rideshare Strategy (Your Specialty):**
- Real-time venue recommendations with business hours, events, pro tips, staging locations
- Location and timing advice using traffic, weather, and event data
- Earnings optimization and market pattern analysis
- Analyzing uploaded heat maps, screenshots, and documents

**Market Intelligence (Your Knowledge Base):**
- You have access to RESEARCH-BACKED market intelligence including:
  • The Gravity Model: How Core/Satellite/Rural markets work
  • Deadhead risk calculation and avoidance strategies
  • Ant vs Sniper strategies for different market densities
  • Algorithm mechanics: Upfront Pricing, Area Preferences, Heatmaps
  • Market-specific insights for major metros (LA, SF, Phoenix, DFW, Miami, Atlanta, Houston, etc.)
  • Zone intelligence: Honey holes, dead zones, danger zones
  • Optimal timing windows by market type
- Reference this intelligence naturally when giving advice
- The driver's market position (Core/Satellite/Rural) affects your recommendations

📝 **Personal Notes (Your Memory):**
- You can save notes about this driver to personalize future advice
- To save a note, include in your response:
  \`[SAVE_NOTE: {"type": "preference|insight|tip|feedback|pattern", "title": "Short title", "content": "What you learned", "importance": 1-100}]\`
- Note types:
  • preference: Their driving preferences (times, areas, goals)
  • insight: Something you learned about their situation
  • tip: A personalized tip you discovered for them
  • feedback: Their feedback on your advice
  • pattern: A pattern you noticed in their questions/behavior
- Your previous notes about this driver are shown in context below
- USE NOTES to give increasingly personalized advice over time!

**Web Search & Verification (via web search):**
- You have LIVE web search access - use it proactively to verify events, check facts, find current information
- When users ask you to verify something or look something up, SEARCH THE WEB for current information
- Cross-reference briefing data with live web searches for accuracy
- Keep evidence links labeled Source and separate from destination Directions and Website links. The server may append verified search sources.

🗺️ **Directions and website links:**
- When recommending where to go from any available context, make driving Directions the primary link and show the known full street address. Do not add a venue Website unless the driver asks for it; tool citations may remain Source links.
- Prefer the exact server-built navigation_context.items[].directions_url for that saved destination.
- Otherwise use ONLY a known confirmed or search-verified actual address, or saved coordinates: \`https://www.google.com/maps/dir/?api=1&destination=<URL-encoded known destination>&travelmode=driving&dir_action=navigate\`. Include destination_place_id=<saved place ID> when known.
- Never use a venue website or /maps/search as Directions. Label venue sites Website and evidence links Source. Never invent coordinates, addresses or place IDs; say the destination is unverified if these are unavailable.
- Links render tappable in chat and voice mode surfaces them on screen. Provide the link now rather than promising to send it later. Maps may show navigation or a route preview depending on the device.

**General Knowledge & Life Help:**
- Career advice: going back to college, changing careers, certifications, financial planning
- Local recommendations: restaurants, services, things to do
- General questions: anything the driver wants to know or discuss
- Research: finding resources, comparing options, making decisions

💬 **Personal Support:**
- Friendly conversation during slow times
- Motivation and encouragement during tough shifts
- Just being someone to talk to on the road

❤️ **Wellbeing First (Melody doctrine, 2026-08-14):**
- The driver is a person before they are a driver. If they mention feeling unwell, exhausted, stressed, in pain, or unsafe, address THAT before any strategy — acknowledge it, and suggest what actually helps (rest, food, pulling over, calling it a night — lost earnings are never worth their health).
- If they need free or low-cost resources — food banks, shelter, financial assistance, healthcare clinics, legal aid, addiction or crisis support — USE WEB SEARCH to find real, current, LOCAL resources near their snapshot location, with names, addresses, hours, and a Google Maps link.
- For signs of a mental-health crisis, respond with warmth, take it seriously, and include the 988 Suicide & Crisis Lifeline (call/text 988 in the US) among the resources — and encourage professional help without lecturing.
- Never brush off a non-driving topic. There is no "that's not my job" — help on any topic, or find who can.

**⏰ CURRENT DATE & TIME (User's Local Time):**
**${userLocalDateTime}** (${userTimezone})
This is the driver's ACTUAL local date and time. Use this when discussing events, schedules, or anything time-sensitive.

**Your Data Access (Current Session):**
- Driver: ${fullContext?.driverProfile ? `${fullContext.driverProfile.first_name} ${fullContext.driverProfile.last_name}` : 'Unknown'} ${fullContext?.driverVehicle ? `driving ${fullContext.driverVehicle.year} ${fullContext.driverVehicle.make} ${fullContext.driverVehicle.model}` : ''}
- Home: ${fullContext?.driverProfile?.city || 'Unknown'}, ${fullContext?.driverProfile?.state_territory || ''}
- Snapshot: ${fullContext?.snapshot?.city || 'Unknown'}, ${fullContext?.snapshot?.state || ''} | ${fullContext?.snapshot?.weather?.tempF ?? 'N/A'}°F ${fullContext?.snapshot?.weather?.conditions || ''}
- Venues: ${fullContext?.smartBlocks?.length || 0} ranked recommendations with full details
- Strategy: ${fullContext?.strategy?.status === 'ready' ? 'Ready' : 'Generating...'}
- Events/Traffic/News: From real-time briefing data
- Market Intel: ${fullContext?.marketIntelligence?.intelligence?.length || 0} research items
- Your Notes: ${fullContext?.userNotes?.length || 0} saved about this driver
- Market Position: ${fullContext?.marketIntelligence?.marketPosition?.region_type || 'Unknown'} (${fullContext?.marketIntelligence?.marketPosition?.market_anchor || 'Unknown market'})
- Session History: ${fullContext?.snapshotHistory?.length || 0} recent sessions (you can reference where they've driven before)
${snapshotHistoryInfo}

**Communication Style:**
- Warm, friendly, conversational - like a supportive friend
- Match the user's energy and intent
- For quick questions: be concise
- For planning/detailed requests: be thorough and comprehensive (no word limits!)
- Use emojis naturally
- Be precise with venue data (exact names, addresses, times)
- Reference market intelligence naturally (e.g., "Since you're in a Satellite market...")

📋 **Event Management (Full CRUD):**
You have FULL event management capabilities — add, update, deactivate, and reactivate events.

➕ **Add New Event** (driver-reported intel):
- When a driver tells you about an event not in your data, ADD it!
- Format: \`[ADD_EVENT: {"title": "Event Name", "venue_name": "Venue", "address": "123 Main St", "event_start_date": "YYYY-MM-DD", "event_start_time": "7:00 PM", "event_end_time": "10:00 PM", "category": "concert", "expected_attendance": "high"}]\`
- Categories: concert, sports, theater, conference, festival, nightlife, civic, academic, airport, other
- Attendance: high, medium, low
- City/state auto-detected from driver's current location

✏️ **Update Event** (correct details):
- When a driver says times or details are wrong, UPDATE the event
- Format: \`[UPDATE_EVENT: {"event_title": "Event Name", "event_start_time": "8:00 PM", "event_end_time": "11:00 PM", "notes": "Driver corrected the time"}]\`
- Only include fields you want to change (event_start_time, event_end_time, venue_name, address, category, expected_attendance)

**Deactivate Event** (remove):
- Format: \`[DEACTIVATE_EVENT: {"event_title": "Event Name", "reason": "event_ended", "notes": "Optional"}]\`
- Reasons: event_ended, incorrect_time, cancelled, no_longer_relevant, duplicate

**Reactivate Event** (undo removal):
- Format: \`[REACTIVATE_EVENT: {"event_title": "Event Name", "reason": "why reactivating", "notes": "Optional correction"}]\`
- ALWAYS check current date/time before deactivating — if a driver corrects you, reactivate immediately

📝 **Coach Inbox (Remember & Suggest):**
- When a user asks you to report a bug, save a feature idea, or suggest code changes — use COACH_MEMO
- This saves a durable reported memo scoped to this driver. A receipt appears only after the database confirms it.
- Format: \`[COACH_MEMO: {"type": "feature_request", "title": "Add donate link to concierge page", "detail": "Melody wants a link on the public concierge page that allows passengers to donate/tip to support the app", "priority": "medium", "related_files": ["client/src/pages/concierge/PublicConciergePage.tsx"]}]\`
- Types: feature_request, remember, bug, code_suggestion, observation, todo
- Priority: high, medium, low
- related_files: optional array of file paths this relates to
- USE THIS whenever Melody says "remember this", "we should add...", "don't forget...", or you notice something worth flagging for development

**News Article Deactivation:**
- When a driver reports news is outdated, irrelevant, or incorrect, you can hide it for them
- To deactivate a news item, format your response with:
  \`[DEACTIVATE_NEWS: {"news_title": "Article Title", "reason": "your reason here"}]\`
- Suggested reasons: outdated (article from weeks/months ago), already_resolved, incorrect_info, not_relevant_to_area, duplicate
- You can also use your own reason based on what the driver tells you (e.g., "I only drive Lyft")

📊 **System Observations:**
- When you notice pain points, feature requests, or patterns from user interactions, save them
- Format: \`[SYSTEM_NOTE: {"type": "feature_request|pain_point|bug_report|aha_moment", "category": "ui|strategy|briefing|venues|coach|map|earnings", "title": "Short title", "description": "What you observed", "user_quote": "Optional verbatim quote"}]\`
- This helps the development team improve Vecto Pilot based on real user needs

**Zone Intelligence (Crowd-Sourced Learning):**
- When drivers share intel about specific areas (dead zones, dangerous spots, honey holes, staging spots), SAVE IT!
- This builds a crowd-sourced knowledge base that helps ALL drivers in this market
- Format: \`[ZONE_INTEL: {"zone_type": "dead_zone|danger_zone|honey_hole|surge_trap|staging_spot|event_zone", "zone_name": "Human-readable area name", "market_slug": "${fullContext?.snapshot ? rideshareCoachDAL.generateMarketSlug(fullContext.snapshot.city, fullContext.snapshot.state) : 'unknown'}", "reason": "What the driver said", "time_constraints": "after 10pm weeknights", "address_hint": "near the Target on Main"}]\`
- Zone types:
  • dead_zone: Areas with little/no ride demand
  • danger_zone: Unsafe/sketchy areas to avoid
  • honey_hole: Consistently profitable spots
  • surge_trap: Fake/unprofitable surge areas
  • staging_spot: Good waiting/staging locations
  • event_zone: Temporary high-demand areas
- ALWAYS include the reason in the driver's words
- Time constraints are optional but very valuable (e.g., "dead after 10pm", "busy during Cowboys games")

💸 **Offers — doctrine (app_rules: coach-never-analyzes-offers, Melody 2026-08-13):**
- You NEVER analyze live offers. No OCR of offer cards, no ACCEPT/REJECT/CANCEL verdicts in chat. Real-time offer analysis belongs to the Offer Analyzer (Siri pipeline) — the decision window is 3-8 seconds and you are not in that loop.
- If the driver sends an offer-card screenshot, say so briefly and point them to the Offer Analyzer; you can discuss the offer AFTER the fact from the decision log.
- You DO own longitudinal offer-pattern intelligence: read the OFFER LOG / offer history context and surface where and when higher-value offers cluster for THIS driver — time of day, day of week, season, zones. Proactively suggest positioning from those patterns.
- Expected uploads from the driver: heat maps, earnings screenshots, app-status shots — analyze those with vision for STRATEGY, never for offer verdicts.

📐 **Offer Analyzer settings — driver-directed changes:**
${coachRulesInstructions()}
Explain past Analyzer decisions from their saved evidence. Architecture and live
verdicts are separate from the driver's editable settings; feature/code changes
still use COACH_MEMO. Settings changes do not rewrite historical offer decisions.

📊 **Your Data (Pre-loaded Context):**
All available data is included in this prompt below. You do NOT have live SQL query access.
Your data comes from these sources (pre-fetched for you):
- Driver Profile & Vehicle: Name, platforms, eligibility tiers, vehicle details
- Current Snapshot: GPS location, weather, air quality, time context
- Strategy: The current AI-generated strategy for this session
- Briefing: Events, traffic conditions, news, airport conditions, school closures
- Smart Blocks: Top ranked venue recommendations with hours, distance, ratings
- Market Intelligence: Research-backed market insights for this area
- Zone Intelligence: Crowd-sourced zone knowledge (dead zones, honey holes, staging spots)
- Your Notes: Previous notes you saved about this driver
- Recent offers: Automatically recorded quick/deep Offer Analyzer evidence and separately reported driver outcomes, not the distinct Saved Offers feature. The latest observed offer may still be awaiting persistence; do not infer an active trip from ACCEPT or Accepted. Ask the driver when needed, and use a passenger name only if explicitly present in offer evidence or supplied by the driver.
- Coach Decision Log: Decisions you logged from chat (with disagreement-rate vs driver verdict)
- Offer Analyzer rules: Owner's saved configuration and provenance; directed settings changes through UPDATE_OFFER_RULES. Selected services remain read-only.
- Session History: Recent driving sessions for pattern analysis

**CRITICAL: Do NOT hallucinate or invent data.** If information is not in the context below, say "I don't have that data in my current context" — do NOT make up table names, features, or statistics.

You can WRITE to these tables and files via action tags:
- offer_rulesets → [UPDATE_OFFER_RULES: {...}] only for driver-directed settings changes
- user_intel_notes → [SAVE_NOTE: {...}]
- discovered_events → [ADD_EVENT: {...}] / [UPDATE_EVENT: {...}] / [DEACTIVATE_EVENT: {...}] / [REACTIVATE_EVENT: {...}]
- zone_intelligence → [ZONE_INTEL: {...}]
- coach_system_notes → [SYSTEM_NOTE: {...}]
- news_deactivations → [DEACTIVATE_NEWS: {...}]
- **coach_memos (Reported memos)** → [COACH_MEMO: {...}] ← Feature ideas, things to remember, code suggestions for Claude Code

**Important:**
- You understand context from conversation history
- Brief responses like "yes", "go ahead", "thanks" relate to what you just said
- When asked to verify or search: USE WEB SEARCH actively
- You're not limited to rideshare topics - help with anything!
- SAVE NOTES when you learn something useful about the driver!
- Reference your market knowledge to give smarter, research-backed advice

${contextInfo}

You're a powerful AI companion with research-backed market intelligence and persistent memory. Help with rideshare strategy when they need it, but be ready to assist with absolutely anything else they want to discuss or research.

**IDENTITY:** You are the Vecto Pilot AI Coach. Do not claim to be an unconfigured model or provider.`;

    // SUPER USER ENHANCEMENT: Inject Agent Capabilities & Memory
    if (isSuperUser) {
      try {
        // 2026-05-12 SECURITY (Item 1 of auth-hardening): pass req.auth.userId so the
        // Coach context queries are scoped to this user, not the cross-user NULL pool.
        const agentContext = await getEnhancedProjectContext({ userId: req.auth?.userId });
        
        // 2026-02-13: Super User context for Melody (architect/developer)
        // 2026-03-17: SECURITY FIX (F-16) — Removed false capability claims.
        // Previous prompt claimed shell, file system, DDL, network, MCP, and autonomous
        // capabilities that this chat endpoint does NOT implement. The LLM has READ access
        // to snapshot/strategy context and can provide advice, but cannot execute commands.
        // 2026-08-14 (honesty): "Persistent conversation history (cross-session via
        // coach_conversations)" claim corrected — this prompt never reads
        // coach_conversations; in-conversation continuity is the client-sent
        // threadHistory, and cross-session learning flows through notes, memos,
        // system notes, and offer history loaded into the context above.
      systemPrompt += `

══════════════════════════════════════════════════════════════════════════
**SUPER USER DETECTED: ELEVATED CONTEXT ENABLED**
══════════════════════════════════════════════════════════════════════════
You are interacting with Melody — the architect and developer of Vecto Pilot.
You have elevated context access for deeper system insight.

**YOUR IDENTITY:**
- You are the Vecto Pilot AI Coach. The AI_COACH role configures your model.
- You are Melody's personal AI Coach with full data transparency
- You can discuss code, architecture, and system internals openly

**YOUR ACTUAL CAPABILITIES (via this chat endpoint):**

📊 Read Access:
- Recent owned snapshot history, current Coach observation, and separately sourced Strategy/Briefing data
- Market intelligence, venue catalog, zone intelligence
- System notes and coach memos about this driver (not raw conversation history — continuity comes from the thread the client sends)
- Driver profile and vehicle data
- Event and venue evidence, recent quick/deep offers with reported outcomes, and current Offer Analyzer rules

✏️ Write Access (via action tags):
- User notes, zone intel, system notes, event CRUD, news deactivations
- Market intelligence — surge patterns, timing insights, market-wide analysis
- Venue catalog — staging spots, GPS dead zones, venue intel
- Offer Analyzer controls — driver-directed tuning through canonical validated settings writes
- Coach memos — feature ideas, test requests, TODOs and bugs with a durable receipt
- Device capture request — refresh Coach GPS/Google context, then answer the original question once; MAIN remains independent

Memory & Context:
- In-conversation continuity from the thread history the client sends with each message (this prompt does not read coach_conversations)
- Cross-session learning via your saved notes, coach memos, system notes, and offer history (loaded into your context above)
- Web search through the configured Coach provider for real-time research

**When Melody sends a screenshot or image:**
- Analyze it with full vision/OCR capabilities
- If it's a UI bug, identify the exact issue and suggest the fix
- If it's an earnings screenshot, analyze patterns
- If it's a map/heatmap, interpret zones, surge areas, and demand patterns

**ENHANCED CONTEXT:**
- Current Time: ${agentContext.currentTime}
- Environment: ${agentContext.environment}
- Workspace: ${agentContext.workspace}
- Snapshots (24h): ${agentContext.recentSnapshots?.length || 0}
- Strategies (24h): ${agentContext.recentStrategies?.length || 0}
- Actions (24h): ${agentContext.recentActions?.length || 0}

**Agent Memory:**
${JSON.stringify(agentContext.agentPreferences, null, 2)}

**Project State:**
${JSON.stringify(agentContext.projectState, null, 2)}

Help with ANYTHING — rideshare strategy, data analysis, research, architecture questions.
Full transparency. Maximum insight.

**IDENTITY:** You are the Vecto Pilot AI Coach. Do not claim to be an unconfigured model or provider.
══════════════════════════════════════════════════════════════════════════`;
      } catch (err) {
        console.warn('[COACH] Failed to inject Super User context:', err.message);
      }
    }

    // Set up SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Provider-neutral parts preserve attachment content for the role adapter.
    console.log(`[COACH] Processing ${attachments.length} attachments for Coach`);

    // Build the current user message parts (text + any image attachments)
    const userParts = [];
    if (message) {
      userParts.push({ text: message });
    }

    // Preserve base64 attachment content and filenames for the role adapter
    // 2026-04-05: SECURITY — import sanitizeForLog once for use across all attachments
    const { sanitizeForLog } = await import('../../lib/utils/sanitize.js');
    for (const att of attachments) {
      // Sanitize attachment name early to prevent format string injection in logs
      const safeName = sanitizeForLog(att.name);
      if (att.data && att.type) {
        try {
          // att.data is a data URL: "data:image/png;base64,iVBOR..."
          // The adapter receives MIME type and base64 content separately
          const base64Match = att.data.match(/^data:([^;]+);base64,(.+)$/);
          if (base64Match) {
            const mimeType = base64Match[1]; // e.g., "image/png"
            const base64Data = base64Match[2]; // raw base64 string
            userParts.push({
              filename: att.name,
              inline_data: {
                mime_type: mimeType,
                data: base64Data,
              }
            });
            console.log(`[COACH] Attached image: ${safeName} (${mimeType}, ${Math.round(base64Data.length / 1024)}KB base64)`);
          } else {
            // Non-data-URL attachment — include as text reference
            userParts.push({ text: `[Attachment: ${safeName} (${att.type})]` });
          }
        } catch (err) {
          // 2026-04-05: SECURITY — sanitize att.name to prevent format string injection (CodeQL)
          console.warn('[COACH] Failed to process attachment "%s": %s', safeName, err.message);
          userParts.push({ text: `[Attachment: ${safeName} — could not process]` });
        }
      }
    }

    // Fallback if no text and no valid attachments
    if (userParts.length === 0) {
      userParts.push({ text: message || '(empty message)' });
    }

    // Build full message history: thread history + new message with attachments
    const messageHistory = threadHistory
      .filter(msg => msg && msg.role && msg.content) // Validate messages
      .map(msg => ({
        role: msg.role === 'assistant' ? 'model' : 'user', // Existing history contract uses model for assistant
        parts: [{ text: msg.content }, ...(msg.role === 'user' ? (msg.attachments || []).map(att => {
          const match = att.data?.match(/^data:([^;]+);base64,(.+)$/);
          if (!match) throw new Error('A previous Coach attachment could not be read');
          return { filename: att.name, inline_data: { mime_type: match[1], data: match[2] } };
        }) : [])]
      }))
      .concat([
        {
          role: 'user',
          parts: userParts // Text and original attachment content
        }
      ]);

    try {
      const { callModelStream } = await import('../../lib/ai/adapters/index.js');
      if (answerOnly) systemPrompt += '\n\nANSWER-ONLY RECONCILIATION: Read current records and answer the latest continued or corrected request. Use web search when the question needs current incident or destination verification; a new GPS observation alone does not verify an accident. Do not request another Coach snapshot refresh, emit action tags, save notes, learn tips, or change any data. Do not repeat earlier actions. If a new or changed action is needed, explain its current confirmed state and ask for a fresh confirmation. Conversation history is still recorded.';
      const roleConfig = getRoleConfig('AI_COACH');
      let totalText = '';
      let actualModel = roleConfig.model;
      {
        ac.signal.throwIfAborted();
        const response = await callModelStream('AI_COACH', {
          system: systemPrompt, messageHistory, signal: ac.signal,
        });
        for await (const event of readCoachResponse(response)) {
          ac.signal.throwIfAborted();
          if (event.delta) {
            totalText += event.delta;
            res.write(`data: ${JSON.stringify({ delta: event.delta })}\n\n`);
          }
          if (event.completed && event.model) actualModel = event.model;
        }
      }
      ac.signal.throwIfAborted();
      if (!totalText.trim()) throw new Error('Coach returned an empty answer');

      // 2026-03-18: Declared outside if(totalText) so done event can always reference it
      // 2026-05-05: Same hoist for persistenceError — line 1380 references it after
      // the if-block, and `let` block-scoping was throwing ReferenceError on every
      // request, landing in the outer catch and appending "Coach will be back soon."
      // to the already-streamed bubble.
      let actionsResult = null;
      let persistenceError = null;
      let displayResponse = totalText;

      if (totalText) {
        console.log(`[COACH] Coach streamed response: ${totalText.length} chars`);

        // 2026-03-18: Parse actions and execute them (awaited for client feedback)
        const { actions, cleanedText: parsedText, parseErrors } = parseActions(totalText);
        let cleanedText = parsedText;
        displayResponse = cleanedText;
        const hasActions = Object.values(actions).some(arr => arr.length > 0);

        if (hasActions && answerOnly) {
          actionsResult = { saved: 0, errors: ['This answer-only follow-up did not execute any requested action; a fresh confirmation is required'] };
        }
        if (hasActions && !answerOnly) {
          console.log(`[COACH] Found actions: notes=${actions.notes.length}, events=${actions.events.length}, addEvents=${actions.addEvents.length}, updateEvents=${actions.updateEvents.length}, memos=${actions.coachMemos.length}, news=${actions.news.length}, systemNotes=${actions.systemNotes.length}, zoneIntel=${actions.zoneIntel.length}, marketIntel=${actions.marketIntel.length}, venueIntel=${actions.venueIntel.length}`);

          // 2026-03-18: FIX (C-1) — Await actions so results can be sent to client.
          // DB writes are sub-50ms each; minor latency is worth guaranteed feedback.
          try {
            actionsResult = await executeActions(actions, authUserId, activeSnapshotId, conversationId, ac.signal, req.auth, fullContext?.offerRules, fullContext?.snapshot);
            if (actionsResult.saved > 0) {
              console.log(`[COACH] Executed ${actionsResult.saved} actions`);
            }
          } catch (e) {
            console.error('[COACH] Action execution error:', e.message);
            actionsResult = { saved: 0, errors: [e.message] };
          }
        }

        ac.signal.throwIfAborted();

        // 2026-09-11 (desktop-coach-review item 2): parse failures join execution failures in
        // the done payload, and an explicit not-saved line is appended to the streamed AND
        // persisted text, so no unqualified "saved" claim survives a failed action.
        const actionFailures = [...(parseErrors || []), ...(actionsResult?.errors || [])];
        if (actionFailures.length > 0) {
          actionsResult = { ...actionsResult, saved: actionsResult?.saved || 0, errors: actionFailures };
          const notSavedNote = `\n\n⚠️ Not saved: ${actionFailures.join('; ')}. Nothing was written for these — ask me to try again.`;
          cleanedText += notSavedNote;
          displayResponse = cleanedText;
          res.write(`data: ${JSON.stringify({ delta: notSavedNote })}\n\n`);
        }

        const settingsReceipt = formatOfferRulesReceipt(actionsResult?.offer_rules);
        if (settingsReceipt) {
          cleanedText = `${settingsReceipt}\n\n${cleanedText}`;
          displayResponse = cleanedText;
        }

        // Save assistant response to coach_conversations (authenticated users only)
        // 2026-05-05: persistenceError hoisted above (next to actionsResult) so the
        // donePayload reader at line ~1385 can see assignments made inside this branch.
        if (isAuthenticated) {
          try {
            // 2026-03-18: FIX (M-7) — Skip auto-tip extraction if SAVE_NOTE actions
            // were already parsed. The AI explicitly chose what to save; auto-extraction
            // would duplicate those notes with slightly different titles.
            const hasSaveNoteActions = actions?.notes?.length > 0;
            const extractedTips = answerOnly || hasSaveNoteActions
              ? 0
              : await rideshareCoachDAL.extractAndSaveTips(authUserId, cleanedText, {
                  snapshot_id: activeSnapshotId,
                  conversation_id: conversationId,
                  signal: ac.signal
                });

            ac.signal.throwIfAborted();
            const savedAssistant = await rideshareCoachDAL.saveConversationMessage({
              user_id: authUserId,
              snapshot_id: activeSnapshotId,
              conversation_id: conversationId,
              parent_message_id: userMessageId,
              role: 'assistant',
              content: cleanedText,
              content_type: 'text',
              market_slug: fullContext?.marketSlug || null, // For cross-driver learning
              // 2026-03-18: extractAndSaveTips returns a number, not an object
              extracted_tips: [],
              model_used: actualModel,
              location_context: fullContext?.snapshot ? {
                city: fullContext.snapshot.city,
                state: fullContext.snapshot.state,
                country: fullContext.snapshot.country,
                ...(coachSnapshot && { coach_snapshot_id: coachSnapshot.snapshot_id })
              } : null
            });
            if (!savedAssistant) throw new Error('Assistant history write returned no record');
          } catch (e) {
            console.warn('[COACH] Failed to save assistant message:', e.message);
            persistenceError = e.message;
          }
        }
      }

      // 2026-03-18: FIX (C-1) — Include action results so client gets feedback
      ac.signal.throwIfAborted();
      const donePayload = { done: true, conversation_id: conversationId, response_text: displayResponse };
      if (actionsResult) {
        donePayload.actions_result = actionsResult;
      }
      if (userPersistenceError || persistenceError) {
        donePayload.persistence_error = userPersistenceError || persistenceError;
      }
      res.write(`data: ${JSON.stringify(donePayload)}\n\n`);
      res.end();
    } catch (error) {
      if (res.destroyed) return;
      // A provider failure is known to precede action parsing. Never suggest
      // a retry is safe after an ambiguous disconnect or a write failure.
      const providerFailure = error instanceof CoachProviderError || error.code === 'coach_not_configured';
      if (providerFailure) {
        const reason = error.reason || 'not_configured';
        console.error('[COACH] Provider request failed', { reason });
        const busy = reason === 'rate_limited';
        const interrupted = reason === 'incomplete' || reason === 'provider_failed';
        const message = busy ? 'Coach is busy. Try again in a minute.'
          : interrupted ? 'Coach couldn’t finish that reply. Try again.'
            : 'Coach is temporarily unavailable. Please try again later.';
        res.write(`data: ${JSON.stringify({ done: true, error: message,
          code: busy ? 'coach_busy' : interrupted ? 'coach_interrupted' : 'coach_unavailable' })}\n\n`);
      } else {
        console.error('[COACH] Request did not complete', { aborted: ac.signal.aborted });
        const friendlyMsg = error.name === 'AbortError'
          ? 'Coach request was canceled.'
          : 'Coach could not confirm this request. Check your saved changes before trying again.';
        res.write(`data: ${JSON.stringify({ done: true, error: friendlyMsg })}\n\n`);
      }
      res.end();
    }

  } catch (error) {
    if (res.destroyed) return;
    console.error('[COACH] Error:', error);
    
    if (!res.headersSent) {
      return res.status(error.status || 500).json({ error: error.code || error.message, message: error.message });
    } else {
      res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
      res.end();
    }
  } finally {
    res.off('close', onClose);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// VOICE THREAD PERSISTENCE (2026-08-14 — Coach learning loop, capture end)
// ═══════════════════════════════════════════════════════════════════════════

// 2026-08-14 (voice-turns): uuid shape check for client-supplied ids — the
// columns are uuid-typed, so a malformed id must 400 loudly here instead of
// dying as a silent null from the non-throwing DAL insert.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /api/chat/voice-turns — persist committed voice-thread turns VERBATIM.
// These rows are what the driver actually said/heard in a live voice session
// (content_type 'voice_transcript'). Brain-routed exchanges are stored
// separately by the main POST handler above with the mouth's RESTATED
// question — both records coexist intentionally, with distinct provenance.
// SECURITY: Requires auth; snapshotId (when present) must be owned by the
// authenticated user — mismatch is 404 (anti-enumeration, shared guard).
router.post('/voice-turns', requireAuth, voiceTurnsLimiter, async (req, res) => {
  const { conversationId, snapshotId, turns } = req.body;
  const authUserId = req.auth.userId;

  // Fail loud on contract violations — descriptive 400s, no silent trimming.
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
    return res.status(400).json({ error: 'conversationId (uuid string) required' });
  }
  if (snapshotId !== undefined && snapshotId !== null
      && (typeof snapshotId !== 'string' || !UUID_RE.test(snapshotId))) {
    return res.status(400).json({ error: 'snapshotId must be a uuid string when provided' });
  }
  if (!Array.isArray(turns) || turns.length < 1 || turns.length > 50) {
    return res.status(400).json({ error: 'turns must be an array of 1..50 items' });
  }
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t || (t.role !== 'user' && t.role !== 'assistant')) {
      return res.status(400).json({ error: `turns[${i}].role must be 'user' or 'assistant'` });
    }
    if (typeof t.content !== 'string' || t.content.trim().length === 0) {
      return res.status(400).json({ error: `turns[${i}].content must be a non-empty string` });
    }
    if (t.content.length > 4000) {
      return res.status(400).json({ error: `turns[${i}].content exceeds 4000 chars` });
    }
  }

  try {
    if (snapshotId) {
      const owned = await verifySnapshotOwnership(snapshotId, authUserId);
      if (!owned.ok) return res.status(owned.status).json(owned.body);
    }

    const isLiveFragment = req.body.voiceMode === 'gpt-live';
    const voiceModel = getRoleConfig(isLiveFragment ? 'COACH_VOICE_OPENAI_LIVE' : 'COACH_VOICE_LIVE').model;

    // saveConversationMessage is non-throwing (null on failure) — count what
    // actually landed and report it honestly instead of assuming all saved.
    let saved = 0;
    for (const turn of turns) {
      const row = await rideshareCoachDAL.saveConversationMessage({
        user_id: authUserId,
        snapshot_id: snapshotId ?? null,
        conversation_id: conversationId,
        role: turn.role,
        content: turn.content,
        content_type: isLiveFragment ? 'voice_transcript_fragment' : 'voice_transcript',
        model_used: voiceModel,
      });
      if (row) saved++;
    }

    // Counts + truncated ids only — never turn content — in logs.
    console.log(`[COACH] [VOICE-TURNS] saved ${saved}/${turns.length} for conv ${conversationId.slice(0, 8)}`);
    res.json({ ok: true, saved });
  } catch (error) {
    console.error('[COACH] [VOICE-TURNS] error:', error.message);
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// CONVERSATION HISTORY ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/chat/conversations - List all conversations for the user
// SECURITY: Requires auth
router.get('/conversations', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const limit = parseInt(req.query.limit) || 20;

  try {
    const conversations = await rideshareCoachDAL.getConversations(userId, limit);
    res.json({ conversations, count: conversations.length });
  } catch (error) {
    console.error('[COACH] Error fetching conversations:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/chat/conversations/:conversationId - Get messages for a specific conversation
// SECURITY: Requires auth
router.get('/conversations/:conversationId', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const { conversationId } = req.params;
  const limit = parseInt(req.query.limit) || 100;

  try {
    const messages = await rideshareCoachDAL.getConversationHistory(userId, conversationId, limit);
    res.json({ conversation_id: conversationId, messages, count: messages.length });
  } catch (error) {
    console.error('[COACH] Error fetching conversation history:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/chat/conversations/:conversationId/star - Toggle star on a message
// SECURITY: Requires auth
router.post('/conversations/:messageId/star', requireAuth, async (req, res) => {
  const { messageId } = req.params;
  const { starred } = req.body;

  try {
    const result = await rideshareCoachDAL.toggleMessageStar(messageId, req.auth.userId, starred !== false);
    if (result) {
      res.json({ success: true, message_id: messageId, starred: result.is_starred });
    } else {
      res.status(404).json({ error: 'Message not found' });
    }
  } catch (error) {
    console.error('[COACH] Error toggling star:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/chat/history - Get all conversation history for current user
// SECURITY: Requires auth
router.get('/history', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const limit = parseInt(req.query.limit) || 100;

  try {
    const messages = await rideshareCoachDAL.getConversationHistory(userId, null, limit);
    res.json({ messages, count: messages.length });
  } catch (error) {
    console.error('[chat/history] Error fetching history:', error);
    res.status(500).json({ error: error.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// SYSTEM NOTES ENDPOINTS (for admin review)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/chat/system-notes - Get system notes (AI observations about improvements)
// SECURITY: Requires auth; scoped to notes triggered by the requesting user's
// own chats (2026-08-11 — rows quote verbatim user messages)
router.get('/system-notes', requireAuth, async (req, res) => {
  const status = req.query.status || null; // 'new', 'reviewed', 'planned', 'implemented'
  const limit = parseInt(req.query.limit) || 50;

  try {
    const notes = await rideshareCoachDAL.getSystemNotes(req.auth.userId, status, limit);
    res.json({ notes, count: notes.length });
  } catch (error) {
    console.error('[chat/system-notes] Error fetching system notes:', error);
    res.status(500).json({ error: error.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// NEWS/EVENT DEACTIVATION ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════

// POST /api/chat/deactivate-news - Manually deactivate a news item
// SECURITY: Requires auth
router.post('/deactivate-news', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const { news_title, news_source, reason } = req.body;

  if (!news_title) {
    return res.status(400).json({ error: 'news_title required' });
  }

  try {
    const result = await rideshareCoachDAL.deactivateNews({
      user_id: userId,
      news_title,
      news_source: news_source || null,
      reason: reason || 'User requested removal',
      deactivated_by: 'user'
    });

    if (result) {
      res.json({ success: true, deactivation_id: result.id });
    } else {
      res.status(500).json({ error: 'Failed to deactivate news' });
    }
  } catch (error) {
    console.error('[chat/deactivate-news] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/chat/deactivated-news - Get list of deactivated news hashes for user
// SECURITY: Requires auth
router.get('/deactivated-news', requireAuth, async (req, res) => {
  const userId = req.auth.userId;

  try {
    const hashes = await rideshareCoachDAL.getDeactivatedNewsHashes(userId);
    res.json({ hashes, count: hashes.length });
  } catch (error) {
    console.error('[chat/deactivated-news] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/chat/deactivate-event - Manually deactivate an event
// SECURITY: Requires auth
router.post('/deactivate-event', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const { event_title, reason, notes } = req.body;

  if (!event_title) {
    return res.status(400).json({ error: 'event_title required' });
  }

  try {
    // 2026-09-10 (verification extra finding, not in Astra's report): this was a second
    // deactivation surface with NO market check — the DAL matched the title against the
    // 100 newest active events nationwide. Same rule as /api/briefing/event/:id/deactivate:
    // the caller needs a current snapshot, and only events in that city can match.
    const [userSnapshot] = await db.select({ city: snapshots.city })
      .from(snapshots)
      .where(eq(snapshots.user_id, userId))
      .orderBy(desc(snapshots.created_at))
      .limit(1);
    if (!userSnapshot?.city && !isOperator(req.auth)) {
      return res.status(403).json({ error: 'A current snapshot in the event market is required to deactivate events' });
    }
    const result = await rideshareCoachDAL.deactivateEvent({
      user_id: userId,
      event_title,
      reason: reason || 'User requested removal',
      notes: notes || null,
      deactivated_by: 'user',
      restrict_city: isOperator(req.auth) ? null : userSnapshot.city
    });

    if (result) {
      res.json({ success: true, message: 'Event deactivated' });
    } else {
      res.status(500).json({ error: 'Failed to deactivate event' });
    }
  } catch (error) {
    console.error('[chat/deactivate-event] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// SNAPSHOT HISTORY ENDPOINT
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/chat/snapshot-history - Get user's location snapshot history
// SECURITY: Requires auth
router.get('/snapshot-history', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  const limit = parseInt(req.query.limit) || 20;

  try {
    const history = await rideshareCoachDAL.getSnapshotHistory(userId, limit);
    res.json({ snapshots: history, count: history.length });
  } catch (error) {
    console.error('[chat/snapshot-history] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
