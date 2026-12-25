// server/lib/coach-dal.js
// AI Coach Data Access Layer - Full Schema Read/Write Access
import { db } from '../../db/drizzle.js';
import { getBriefingReadiness } from '../briefing/briefing-readiness.js';
import { readCoachEventFollowup } from './coach-event-followup.js';
import { contextTimestamp, describeStrategyStatus, getCoachContextProgress, strategyContextState } from './coach-context-progress.js';
import {
  snapshots,
  strategies,
  ranking_candidates,
  rankings,
  briefings,
  venue_feedback,
  strategy_feedback,
  venue_catalog,
  venue_metrics,
  actions,
  market_intelligence,
  user_intel_notes,
  platform_data,
  driver_profiles,
  driver_vehicles,
  discovered_events,
  coach_conversations,
  coach_system_notes,
  news_deactivations,
  zone_intelligence,
  offer_intelligence,   // 2026-02-17: Structured offer analytics (replaces intercepted_signals)
  offer_outcomes,
  offer_rulesets,
  coach_offer_decisions, // 2026-05-05: Driver-decision intel logged from Coach chat
  coach_memos           // 2026-05-12: Coach → Claude Code memo queue, DB-backed for Cloud Run survivability
} from '../../../shared/schema.js';
import { formatCoordinate, normalizeCoordinates } from '../../../shared/coordinates.js';
import { eq, desc, and, or, sql, isNull, gte, inArray, asc, lte, ilike } from 'drizzle-orm';
import crypto from 'crypto';
// Path: from server/lib/ai/ → ../events/ resolves to server/lib/events/
import { VALIDATION_SCHEMA_VERSION, validateEvent } from '../events/pipeline/validateEvent.js';
import { normalizeEvent } from '../events/pipeline/normalizeEvent.js';
import { generateEventHash } from '../events/pipeline/hashEvent.js';
import { withEventVenueLock, resolveEventWriteHash } from '../briefing/cleanup-events.js';
// 2026-07-06: daypart adapter — normalize legacy keys, human labels for prompts
import { normalizeDayPartKey, dayPartLabel } from '../location/daypart.js';
// 2026-08-17 (Melody): the Coach mines the offer table for longitudinal patterns
// (time of day / weekday / pickup area / product / month) — never live verdicts.
import { formatOfferPatterns } from '../offers/offer-patterns.js';
import { formatDriverServicePreferences, formatDriverEconomics } from '../driver-preferences.js';
import { migrateRuleset } from '../offers/rules-engine.js';
import { validateRuleset } from '../offers/ruleset-schema.js';
import { hashRuleset } from '../offers/ruleset-hash.js';
import { initialRulesetFromProfile } from '../offers/profile-ruleset.js';

// Snapshot weather retains Google's measured value/unit, while Briefing weather
// stores numeric display values. Preserve both contracts, including zero.
function weatherWind(weather) {
  const speed = weather?.windSpeed;
  const value = typeof speed === 'number' ? speed : speed?.value;
  const unit = typeof speed === 'number' ? weather.windSpeedUnit : speed?.unit;
  const label = { MILES_PER_HOUR: 'mph', KILOMETERS_PER_HOUR: 'km/h', mph: 'mph', 'km/h': 'km/h' }[unit];
  return Number.isFinite(value) && value >= 0 && label ? `${value} ${label}` : null;
}

function weatherTemperature(weather) {
  if (Number.isFinite(weather?.temperature) && ['F', 'C'].includes(weather.tempUnit)) {
    return `${weather.temperature}°${weather.tempUnit}`;
  }
  const measured = weather?.temperature;
  const unit = { FAHRENHEIT: 'F', CELSIUS: 'C' }[measured?.unit];
  if (Number.isFinite(measured?.degrees) && unit) return `${measured.degrees}°${unit}`;
  if (Number.isFinite(weather?.tempF)) return `${weather.tempF}°F`;
  if (Number.isFinite(weather?.tempC)) return `${weather.tempC}°C`;
  return 'N/A';
}

/**
 * CoachDAL - Full schema read access for AI Coach
 * 
 * Entry Point: strategy_id (visible on UI)
 * Saved guidance uses its original snapshot_id. An independently verified Coach
 * snapshot can supply current location without moving that saved guidance.
 * 
 * Access contract:
 * - Scoped by user_id and snapshot_id (waterfall tracking)
 * - Full read access to entire schema (no mutations)
 * - Null-safe reads (missing data returns null, not errors)
 * - Temporal alignment: preserve observation times and source identities
 */
// 2026-09-11 (desktop-coach-review item 4, verified in the current tree): the DATA ACCESS
// SUMMARY labelled ANY non-empty briefing object "Complete" — including the empty-arrays
// object returned for a MISSING row — so the Coach was told a Briefing existed when
// generation had not started, was still pending or had failed. The label is now derived
// from briefings.status / generated_at and the same readiness rules Strategy uses
// (server/lib/briefing/briefing-readiness.js). Legacy rows without a completion marker are
// called out as unverified rather than promoted to complete.
export function describeBriefingStatus(briefing) {
  if (!briefing || briefing.exists === false) {
    if (briefing?.source_state === 'read_failed' || briefing?.status === 'read_failed') {
      return `Unavailable — Briefing read failed (${briefing.error || 'unknown error'}); do not present Briefing facts as current`;
    }
    return 'Unavailable — no Briefing row for this snapshot; do not present Briefing facts as current';
  }
  const readiness = briefing.readiness || {};
  const issues = readiness.issues ? Object.entries(readiness.issues).map(([section, reason]) => `${section}: ${reason}`).join('; ') : '';
  if (briefing.status === 'error' || readiness.failed) {
    return `Failed${issues ? ` (${issues})` : ''}; Briefing sections below may be missing or stale`;
  }
  if (readiness.ready) {
    const at = briefing.generated_at ? new Date(briefing.generated_at).toISOString() : 'unknown time';
    return `Complete (generated ${at})`;
  }
  if (briefing.status === 'pending') {
    return `Pending — generation in progress${issues ? ` (${issues})` : ''}; do not present Briefing facts as current`;
  }
  if (briefing.status == null) {
    return `Unverified legacy Briefing (no completion marker)${issues ? ` — ${issues}` : ''}; treat its facts as provisional`;
  }
  return `Incomplete (${briefing.status})${issues ? ` — ${issues}` : ''}; treat Briefing facts as provisional`;
}

export class RideshareCoachDAL {
  /**
   * Resolve strategy_id to snapshot_id + user_id (entry point)
   * @param {string} strategyId - Strategy ID from UI
   * @returns {Promise<Object|null>} {snapshot_id, user_id, session_id} or null
   */
  async resolveStrategyToSnapshot(strategyId) {
    try {
      // 2026-01-14: FIX - Use 'id' instead of dropped 'strategy_id' column
      const [strat] = await db
        .select({
          id: strategies.id,
          snapshot_id: strategies.snapshot_id,
          user_id: strategies.user_id
        })
        .from(strategies)
        .where(eq(strategies.id, strategyId))
        .limit(1);

      if (!strat) return null;

      // Get session_id from snapshot
      const [snap] = await db
        .select({ session_id: snapshots.session_id })
        .from(snapshots)
        .where(eq(snapshots.snapshot_id, strat.snapshot_id))
        .limit(1);

      return {
        snapshot_id: strat.snapshot_id,
        user_id: strat.user_id,
        session_id: snap?.session_id || null,
        strategy_id: strat.id  // Return id as strategy_id for backwards compatibility
      };
    } catch (error) {
      console.error('[COACH] resolveStrategyToSnapshot error:', error);
      return null;
    }
  }
  /**
   * Get header snapshot with timezone, DST, day-of-week, day-part, location display
   * Location data is pulled from snapshots table (authoritative source)
   * 2026-01-10: Fixed comment - users table has no location data (per SAVE-IMPORTANT.md)
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @returns {Promise<Object|null>} Snapshot context or null
   */
  async getHeaderSnapshot(snapshotId, savedSnapshot = null) {
    try {
      const snap = savedSnapshot ?? (await db
        .select()
        .from(snapshots)
        .where(eq(snapshots.snapshot_id, snapshotId))
        .limit(1))[0];

      if (!snap) return null;

      // Header aliases describe the saved observation; they must not invent missing time fields.
      const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      const dow = snap.dow ?? null;
      const day_of_week = dow != null ? dayNames[dow] : 'Unknown';
      const is_weekend = dow === 0 || dow === 6;

      // NO FALLBACK - timezone is required for accurate coach context
      if (!snap.timezone) {
        console.warn('[COACH] Snapshot missing timezone - coach context may be inaccurate');
      }
      return {
        ...snap,
        source_record: snap,
        snapshot_id: snap.snapshot_id,
        user_id: snap.user_id,
        iso_timestamp: contextTimestamp(snap.created_at),
        timezone: snap.timezone || null,  // NO FALLBACK - let consumer handle missing timezone
        day_of_week,
        is_weekend,
        dow: dow,
        hour: snap.hour ?? null,
        // 2026-07-06: normalized canonical key (legacy late_morning_noon/afternoon
        // rows map to early_afternoon/late_afternoon); 'unknown' states absence honestly
        day_part: normalizeDayPartKey(snap.day_part_key) || 'unknown',
        location_display: snap.formatted_address || `${snap.city || 'Unknown'}, ${snap.state || ''}`,
        city: snap.city || null,
        state: snap.state || null,
        lat: snap.lat,
        lng: snap.lng,
        weather: snap.weather,
        air: snap.air,
        // 2026-01-14: airport_context dropped - get from briefings.airport_conditions if needed
      };
    } catch (error) {
      console.error('[COACH] getHeaderSnapshot error:', error);
      return null;
    }
  }

  /**
   * Get latest strategy for snapshot
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @returns {Promise<Object|null>} Strategy data or null
   */
  async getLatestStrategy(snapshotId) {
    try {
      // Read independently of Briefing so its failure cannot hide a saved Strategy.
      const [strat] = await db
        .select()
        .from(strategies)
        .where(eq(strategies.snapshot_id, snapshotId))
        .orderBy(desc(strategies.created_at))
        .limit(1);

      if (!strat) return null;

      return {
        ...strat,
        snapshot_id: strat.snapshot_id,
        user_id: strat.user_id,
        strategy_text: strat.strategy_for_now || null,
        strategy_for_now: strat.strategy_for_now,
        strategy_timestamp: contextTimestamp(strat.updated_at || strat.created_at),
        status: strat.status,
      };
    } catch (error) {
      console.error('[COACH] getLatestStrategy error:', error);
      return { source_state: 'read_failed', status: 'read_failed', strategy_for_now: null };
    }
  }

  /**
   * Get comprehensive briefing from briefings table
   * NOTE: Briefing data is stored in separate `briefings` table, NOT in strategies table
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @returns {Promise<Object>} Complete briefing data
   */
  async getComprehensiveBriefing(snapshotId) {
    try {
      // Get briefing from briefings table (the ONLY source for briefing data)
      const [briefingRecord] = await db
        .select()
        .from(briefings)
        .where(eq(briefings.snapshot_id, snapshotId))
        .limit(1);

      if (!briefingRecord) {
        // 2026-09-11: a missing row is reported as such (desktop-coach-review item 4) AND
        // carries the candidate's source contract (status pending, no source_record).
        return {
          exists: false,
          status: 'pending',
          source_state: 'missing',
          source_record: null,
          readiness: { ready: false, failed: false, issues: {} },
          events: [],
          traffic: [],
          news: [],
        };
      }

      return {
        // 2026-09-11: real completion state for the prompt summary (see describeBriefingStatus)
        // plus the full saved record for the Coach's source context (candidate contract).
        exists: true,
        source_record: briefingRecord,
        status: briefingRecord.status || null,
        generated_at: briefingRecord.generated_at || null,
        readiness: getBriefingReadiness(briefingRecord, snapshotId),
        // Events, news, traffic from briefings table
        events: briefingRecord.events || [],
        traffic: briefingRecord.traffic_conditions || {},
        news: briefingRecord.news || { items: [] },
        school_closures: briefingRecord.school_closures || [],
        // Structured API data
        weather_current: briefingRecord.weather_current || null,
        weather_forecast: briefingRecord.weather_forecast || null,
        traffic_conditions: briefingRecord.traffic_conditions || null,
        briefing_news: briefingRecord.news || null,
        briefing_events: briefingRecord.events || null,
        airport_conditions: briefingRecord.airport_conditions || null,
        // 2026-07-06: holiday section (moved from snapshots)
        holiday: briefingRecord.holiday || null,
      };
    } catch (error) {
      console.error('[COACH] getComprehensiveBriefing error:', error);
      // 2026-09-11: a read failure is not "no data" — say so in the summary and the source contract.
      return {
        exists: false,
        status: 'error',
        source_state: 'read_failed',
        source_record: null,
        error: error.message,
        readiness: { ready: false, failed: false, issues: {} },
        events: [],
        traffic: [],
        news: [],
      };
    }
  }

  /**
   * Get feedback data (venue + strategy feedback)
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @returns {Promise<Object>} Feedback data
   */
  async getFeedback(snapshotId) {
    try {
      const [venueFeedback, strategyFeedback] = await Promise.all([
        db.select()
          .from(venue_feedback)
          .where(eq(venue_feedback.snapshot_id, snapshotId)),
        db.select()
          .from(strategy_feedback)
          .where(eq(strategy_feedback.snapshot_id, snapshotId))
      ]);

      return {
        venue_feedback: venueFeedback || [],
        strategy_feedback: strategyFeedback || [],
      };
    } catch (error) {
      console.error('[COACH] getFeedback error:', error);
      return { venue_feedback: [], strategy_feedback: [] };
    }
  }

  /**
   * Get venue data (catalog + metrics for recommended locations)
   * @param {string} snapshotId - Snapshot ID to scope reads (via ranking_candidates)
   * @returns {Promise<Object>} Venue catalog + metrics
   */
  async getVenueData(snapshotId) {
    try {
      // Get all venues from ranking_candidates for this snapshot
      const candidates = await db
        .select()
        .from(ranking_candidates)
        .where(eq(ranking_candidates.snapshot_id, snapshotId));

      if (candidates.length === 0) return { candidates_count: 0, place_ids: [], venues: [] };

      // Get place_ids
      const placeIds = [...new Set(candidates.map(c => c.place_id).filter(Boolean))];

      if (placeIds.length === 0) return { candidates_count: 0, place_ids: [], venues: [] };

      // Get venue catalog data using IN operator
      const { inArray } = await import('drizzle-orm');
      const venues = await db
        .select()
        .from(venue_catalog)
        .where(inArray(venue_catalog.place_id, placeIds));

      return {
        candidates_count: candidates.length,
        place_ids: placeIds,
        venues: venues || [],
      };
    } catch (error) {
      console.error('[COACH] getVenueData error:', error);
      return { candidates_count: 0, place_ids: [], venues: [] };
    }
  }

  /**
   * Get driver actions for this snapshot (dwell times, selections)
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @returns {Promise<Array>} Actions taken
   */
  async getActions(snapshotId) {
    try {
      const driverActions = await db
        .select()
        .from(actions)
        .where(eq(actions.snapshot_id, snapshotId));

      return driverActions || [];
    } catch (error) {
      console.error('[COACH] getActions error:', error);
      return [];
    }
  }



  /**
   * Get smart blocks (location cards with navigation metadata)
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @returns {Promise<Array>} Array of smart blocks
   */
  async getSmartBlocks(snapshotId) {
    try {
      // Find ranking for this snapshot
      const [ranking] = await db
        .select()
        .from(rankings)
        .where(eq(rankings.snapshot_id, snapshotId))
        .limit(1);

      if (!ranking) {
        return [];
      }

      // Get candidates for this ranking
      const candidates = await db
        .select({
          name: ranking_candidates.name,
          lat: ranking_candidates.lat,
          lng: ranking_candidates.lng,
          place_id: ranking_candidates.place_id,
          distance_miles: ranking_candidates.distance_miles,
          drive_minutes: ranking_candidates.drive_minutes,
          value_per_min: ranking_candidates.value_per_min,
          value_grade: ranking_candidates.value_grade,
          not_worth: ranking_candidates.not_worth,
          pro_tips: ranking_candidates.pro_tips,
          closed_reasoning: ranking_candidates.closed_reasoning,
          staging_tips: ranking_candidates.staging_tips,
          business_hours: ranking_candidates.business_hours,
          venue_events: ranking_candidates.venue_events,
          rank: ranking_candidates.rank,
        })
        .from(ranking_candidates)
        .where(eq(ranking_candidates.ranking_id, ranking.ranking_id))
        .orderBy(ranking_candidates.rank);

      return candidates.map(c => ({
        name: c.name,
        coordinates: { lat: c.lat, lng: c.lng },
        placeId: c.place_id,
        distance_miles: c.distance_miles,
        drive_minutes: c.drive_minutes,
        value_per_min: c.value_per_min,
        value_grade: c.value_grade,
        not_worth: c.not_worth,
        pro_tips: c.pro_tips || [],
        closed_reasoning: c.closed_reasoning,
        staging_tips: c.staging_tips,
        business_hours: c.business_hours,
        event_badge: c.venue_events?.badge,
        event_summary: c.venue_events?.summary,
        has_event: c.venue_events?.has_events || false,
        rank: c.rank,
      }));
    } catch (error) {
      console.error('[COACH] getSmartBlocks error:', error);
      return [];
    }
  }

  /**
   * Get market intelligence for the user's location
   * Includes universal intel + market-specific intel
   * @param {string} city - City name
   * @param {string} state - State name
   * @param {string} platform - Platform filter ('uber', 'lyft', 'both')
   * @returns {Promise<Object>} Market intelligence data
   */
  async getMarketIntelligence(city, state, platform = 'both') {
    try {
      if (!city || !state) {
        return { marketPosition: null, intelligence: [], userNotes: [] };
      }

      // First, look up the market for this city
      const [cityData] = await db
        .select({
          market_anchor: platform_data.market_anchor,
          region_type: platform_data.region_type,
          market: platform_data.market,
        })
        .from(platform_data)
        .where(and(
          eq(platform_data.city, city),
          eq(platform_data.platform, 'uber')
        ))
        .limit(1);

      const marketAnchor = cityData?.market_anchor || null;
      const regionType = cityData?.region_type || null;
      const marketSlug = marketAnchor ? marketAnchor.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '') : null;

      // Build query for intelligence - universal + market-specific
      const intelligenceQuery = db
        .select({
          id: market_intelligence.id,
          market: market_intelligence.market,
          market_slug: market_intelligence.market_slug,
          intel_type: market_intelligence.intel_type,
          intel_subtype: market_intelligence.intel_subtype,
          title: market_intelligence.title,
          summary: market_intelligence.summary,
          content: market_intelligence.content,
          neighborhoods: market_intelligence.neighborhoods,
          tags: market_intelligence.tags,
          priority: market_intelligence.priority,
          confidence: market_intelligence.confidence,
          coach_priority: market_intelligence.coach_priority,
        })
        .from(market_intelligence)
        .where(and(
          eq(market_intelligence.is_active, true),
          eq(market_intelligence.coach_can_cite, true),
          or(
            eq(market_intelligence.market_slug, 'universal'),
            marketSlug ? eq(market_intelligence.market_slug, marketSlug) : sql`false`
          ),
          or(
            eq(market_intelligence.platform, 'both'),
            eq(market_intelligence.platform, platform)
          )
        ))
        .orderBy(desc(market_intelligence.coach_priority), desc(market_intelligence.priority))
        .limit(25);

      const intelligence = await intelligenceQuery;

      // Calculate deadhead risk
      let deadheadRisk = null;
      if (regionType) {
        const riskMap = {
          'Core': { level: 'low', score: 20, description: 'Low risk - high demand density, easy return trips' },
          'Satellite': { level: 'medium', score: 50, description: 'Moderate risk - favor rides toward Core cities' },
          'Rural': { level: 'high', score: 80, description: 'High risk - expect long unpaid returns' }
        };
        deadheadRisk = riskMap[regionType] || null;
      }

      return {
        marketPosition: {
          city,
          state,
          market_anchor: marketAnchor,
          region_type: regionType,
          market_slug: marketSlug,
          deadhead_risk: deadheadRisk,
        },
        intelligence: intelligence || [],
      };
    } catch (error) {
      console.error('[COACH] getMarketIntelligence error:', error);
      return { marketPosition: null, intelligence: [] };
    }
  }

  /**
   * Get user-specific intel notes (coach memories about this user)
   * @param {string} userId - User ID
   * @param {number} limit - Max notes to retrieve
   * @returns {Promise<Array>} User intel notes
   */
  async getUserNotes(userId, limit = 20) {
    try {
      if (!userId) return [];

      const notes = await db
        .select()
        .from(user_intel_notes)
        .where(and(
          eq(user_intel_notes.user_id, userId),
          eq(user_intel_notes.is_active, true),
          or(
            isNull(user_intel_notes.valid_until),
            gte(user_intel_notes.valid_until, new Date())
          )
        ))
        .orderBy(
          desc(user_intel_notes.is_pinned),
          desc(user_intel_notes.importance),
          desc(user_intel_notes.created_at)
        )
        .limit(limit);

      return notes || [];
    } catch (error) {
      console.error('[COACH] getUserNotes error:', error);
      return [];
    }
  }

  /**
   * Save a new intel note from coach interaction
   * @param {Object} noteData - Note data to save
   * @returns {Promise<Object|null>} Saved note or null
   */
  async saveUserNote(noteData) {
    try {
      const {
        user_id,
        snapshot_id,
        note_type = 'insight',
        category,
        title,
        content,
        context,
        market_slug,
        neighborhoods,
        importance = 50,
        confidence = 80,
        source_message_id,
        created_by = 'ai_coach'
      } = noteData;

      if (!user_id || !content) {
        console.warn('[COACH] saveUserNote: missing user_id or content');
        return null;
      }

      const [note] = await db
        .insert(user_intel_notes)
        .values({
          user_id,
          snapshot_id,
          note_type,
          category,
          title,
          content,
          context,
          market_slug,
          neighborhoods,
          importance,
          confidence,
          source_message_id,
          created_by,
        })
        .returning();

      console.log(`[COACH] Saved user note: ${note.id} (${note_type})`);
      return note;
    } catch (error) {
      console.error('[COACH] saveUserNote error:', error);
      return null;
    }
  }

  /**
   * Increment times_referenced for a note (when coach uses it)
   * @param {string} noteId - Note ID
   */
  async incrementNoteReference(noteId) {
    try {
      await db
        .update(user_intel_notes)
        .set({
          times_referenced: sql`${user_intel_notes.times_referenced} + 1`,
          updated_at: new Date()
        })
        .where(eq(user_intel_notes.id, noteId));
    } catch (error) {
      console.error('[COACH] incrementNoteReference error:', error);
    }
  }

  /**
   * Get driver profile and vehicle information
   * @param {string} userId - User ID
   * @returns {Promise<Object>} Driver profile and vehicle data
   */
  async getDriverProfile(userId) {
    try {
      if (!userId) {
        console.log('[COACH] getDriverProfile: No userId provided');
        return { profile: null, vehicle: null };
      }

      console.log(`[COACH] getDriverProfile: Looking up profile for user ${userId.slice(0, 8)}...`);

      // Get driver profile - only select columns that exist in schema
      const [profile] = await db
        .select({
          id: driver_profiles.id,
          user_id: driver_profiles.user_id,
          first_name: driver_profiles.first_name,
          last_name: driver_profiles.last_name,
          driver_nickname: driver_profiles.driver_nickname,
          email: driver_profiles.email,
          phone: driver_profiles.phone,
          address_1: driver_profiles.address_1,
          address_2: driver_profiles.address_2,
          city: driver_profiles.city,
          state_territory: driver_profiles.state_territory,
          zip_code: driver_profiles.zip_code,
          country: driver_profiles.country,
          home_lat: driver_profiles.home_lat,
          home_lng: driver_profiles.home_lng,
          home_timezone: driver_profiles.home_timezone,
          market: driver_profiles.market,
          rideshare_platforms: driver_profiles.rideshare_platforms,
          selected_services: driver_profiles.selected_services,
          // Vehicle eligibility
          elig_economy: driver_profiles.elig_economy,
          elig_xl: driver_profiles.elig_xl,
          elig_xxl: driver_profiles.elig_xxl,
          elig_comfort: driver_profiles.elig_comfort,
          elig_luxury_sedan: driver_profiles.elig_luxury_sedan,
          elig_luxury_suv: driver_profiles.elig_luxury_suv,
          // Vehicle attributes
          attr_electric: driver_profiles.attr_electric,
          attr_green: driver_profiles.attr_green,
          attr_wav: driver_profiles.attr_wav,
          attr_ski: driver_profiles.attr_ski,
          attr_car_seat: driver_profiles.attr_car_seat,
          fuel_economy_mpg: driver_profiles.fuel_economy_mpg,
          earnings_goal_daily: driver_profiles.earnings_goal_daily,
          shift_hours_target: driver_profiles.shift_hours_target,
          max_deadhead_mi: driver_profiles.max_deadhead_mi,
          // Service preferences
          pref_pet_friendly: driver_profiles.pref_pet_friendly,
          pref_teen: driver_profiles.pref_teen,
          pref_assist: driver_profiles.pref_assist,
          pref_shared: driver_profiles.pref_shared,
          // Timestamps
          created_at: driver_profiles.created_at,
          updated_at: driver_profiles.updated_at,
        })
        .from(driver_profiles)
        .where(eq(driver_profiles.user_id, userId))
        .limit(1);

      if (!profile) {
        console.log(`[COACH] getDriverProfile: No profile found for user ${userId.slice(0, 8)}`);
        return { profile: null, vehicle: null };
      }

      console.log(`[COACH] getDriverProfile: Found profile for ${profile.first_name} ${profile.last_name}`);

      // Get primary vehicle
      const [vehicle] = await db
        .select({
          id: driver_vehicles.id,
          year: driver_vehicles.year,
          make: driver_vehicles.make,
          model: driver_vehicles.model,
          color: driver_vehicles.color,
          license_plate: driver_vehicles.license_plate,
          seatbelts: driver_vehicles.seatbelts,
          is_primary: driver_vehicles.is_primary,
        })
        .from(driver_vehicles)
        .where(and(
          eq(driver_vehicles.driver_profile_id, profile.id),
          eq(driver_vehicles.is_primary, true),
          eq(driver_vehicles.is_active, true)
        ))
        .limit(1);

      if (vehicle) {
        console.log(`[COACH] getDriverProfile: Found vehicle ${vehicle.year} ${vehicle.make} ${vehicle.model}`);
      } else {
        console.log(`[COACH] getDriverProfile: No vehicle found for profile ${profile.id.slice(0, 8)}`);
      }

      return {
        profile,
        vehicle: vehicle || null,
      };
    } catch (error) {
      console.error('[COACH] getDriverProfile error:', error);
      return { profile: null, vehicle: null };
    }
  }

  // Read on every Coach turn, scoped to the authenticated owner. A document or
  // process cache cannot establish the driver's current saved Analyzer rules.
  async getOfferRules(userId, profile = null) {
    const unavailable = source_state => ({ source_state, config: null, version: null, hash: null, updated_at: null });
    if (!userId) return unavailable('unavailable');
    try {
      const [row] = await db.select({
        config: offer_rulesets.config, version: offer_rulesets.version,
        config_hash: offer_rulesets.config_hash, updated_at: offer_rulesets.updated_at,
      }).from(offer_rulesets).where(eq(offer_rulesets.user_id, userId)).limit(1);
      if (!row) {
        if (!profile || profile.user_id !== userId) return unavailable('unavailable');
        const { config, sourceFields } = initialRulesetFromProfile(profile);
        return { source_state: 'profile_defaults', config, version: null, hash: hashRuleset(config), updated_at: null, source_fields: sourceFields };
      }
      if (!row.config || typeof row.config !== 'object' || Array.isArray(row.config)
        || !row.config.global || typeof row.config.global !== 'object' || Array.isArray(row.config.global)) {
        return unavailable('invalid');
      }
      const parsed = validateRuleset(migrateRuleset(row.config));
      if (!parsed.ok || !Number.isInteger(row.version) || row.version < 1 || hashRuleset(row.config) !== row.config_hash) {
        return unavailable('invalid');
      }
      return { source_state: 'saved', config: parsed.config, version: row.version, hash: row.config_hash,
        effective_hash: hashRuleset(parsed.config), stored_schema_version: row.config.schema_version ?? null, updated_at: row.updated_at };
    } catch {
      return unavailable('read_failed');
    }
  }

  /**
   * Get complete context for AI Coach - Full schema access
   * Combines snapshot, strategy, briefing, smart blocks, feedback, and venue data
   *
   * Entry points:
   * - snapshotId: Direct snapshot access
   * - strategyId: Via strategy_id → snapshot_id resolution
   *
   * @param {string} snapshotId - Snapshot ID to scope reads
   * @param {string} strategyId - Alternative entry point (strategy_id from UI)
   * @param {string} authenticatedUserId - Optional authenticated user ID for driver profile lookup
   * @returns {Promise<Object>} Complete coach context with full schema access
   */
  async getCompleteContext(snapshotId, strategyId, authenticatedUserId = null, { coachSnapshot = null } = {}) {
    try {
      // Resolve strategy_id to snapshot_id if needed
      let activeSnapshotId = snapshotId;
      if (!activeSnapshotId && strategyId) {
        const resolution = await this.resolveStrategyToSnapshot(strategyId);
        if (!resolution) {
          console.warn('[COACH] Could not resolve strategy_id:', strategyId);
          return {
            snapshot: null,
            strategy: null,
            briefing: {},
            smartBlocks: [],
            feedback: { venue_feedback: [], strategy_feedback: [] },
            venueData: [],
            actions: [],
            status: 'invalid_strategy_id',
          };
        }
        activeSnapshotId = resolution.snapshot_id;
      }

      // Fetch all schema data in parallel (first batch)
      const [
        sourceSnapshot,
        strategy,
        briefing,
        smartBlocks,
        feedback,
        venueData,
        driverActions
      ] = await Promise.all([
        activeSnapshotId ? this.getHeaderSnapshot(activeSnapshotId) : null,
        activeSnapshotId ? this.getLatestStrategy(activeSnapshotId) : null,
        activeSnapshotId ? this.getComprehensiveBriefing(activeSnapshotId) : { exists: false, source_state: 'missing', status: null, source_record: null },
        activeSnapshotId ? this.getSmartBlocks(activeSnapshotId) : [],
        activeSnapshotId ? this.getFeedback(activeSnapshotId) : { venue_feedback: [], strategy_feedback: [] },
        activeSnapshotId ? this.getVenueData(activeSnapshotId) : [],
        activeSnapshotId ? this.getActions(activeSnapshotId) : [],
      ]);
      // Only the authenticated route supplies this independently verified row.
      // All saved guidance above remains scoped to its original source ID.
      const snapshot = coachSnapshot
        ? await this.getHeaderSnapshot(coachSnapshot.snapshot_id, coachSnapshot) : sourceSnapshot;
      const savedContextSource = coachSnapshot ? {
        source_state: sourceSnapshot ? 'historical_saved_context' : 'unavailable',
        snapshot_id: activeSnapshotId ?? null,
        coach_snapshot_id: coachSnapshot.snapshot_id,
        observed_at: contextTimestamp(sourceSnapshot?.permissions?.observed_at || sourceSnapshot?.created_at),
        briefing_generated_at: contextTimestamp(briefing?.generated_at),
        briefing_generation_token: briefing?.source_record?.generation_token ?? null,
        location: sourceSnapshot ? { city: sourceSnapshot.city, state: sourceSnapshot.state, country: sourceSnapshot.country, timezone: sourceSnapshot.timezone } : null,
        geography_matches: sourceSnapshot ? ['city', 'state', 'country'].every(field =>
          typeof sourceSnapshot[field] === 'string' && typeof snapshot[field] === 'string' &&
          sourceSnapshot[field].trim().toLowerCase() === snapshot[field].trim().toLowerCase()) : null,
      } : null;

      // Fetch market intelligence, user notes, and driver profile (depends on snapshot for city/state/user_id)
      let marketIntelligence = { marketPosition: null, intelligence: [] };
      let userNotes = [];
      let driverData = { profile: null, vehicle: null };
      let offerRules = { source_state: 'unavailable', config: null };
      // 2026-02-17: FIX — offerData must be declared in outer scope (was const inside if block, causing ReferenceError)
      let offerData = { offers: [], stats: null };
      // 2026-05-05: Hoisted alongside offerData for the same reason — outer-scope visibility
      // for the return assembly below regardless of which branch populates it.
      let coachOfferDecisions = { decisions: [], stats: null };
      let offerPatterns = null; // 2026-08-17: { rows, total, windowDays } or null
      // 2026-05-26: Coach self-context — its own prior memos and system notes about this driver
      let coachMemos = [];
      let coachSystemNotes = [];

      if (snapshot) {
        // Use authenticated user ID if provided, otherwise fall back to snapshot's user_id
        const effectiveUserId = authenticatedUserId || snapshot.user_id;
        console.log(`[COACH] getCompleteContext: Snapshot user_id = ${snapshot.user_id || 'NULL'}, authenticated = ${authenticatedUserId || 'NULL'}, effective = ${effectiveUserId || 'NULL'}, city = ${snapshot.city}`);

        const [intel, notes, driver, offers, coachDecisions, memos, sysNotes, patterns] = await Promise.all([
          this.getMarketIntelligence(snapshot.city, snapshot.state),
          effectiveUserId ? this.getUserNotes(effectiveUserId) : Promise.resolve([]),
          effectiveUserId ? this.getDriverProfile(effectiveUserId) : Promise.resolve({ profile: null, vehicle: null }),
          // 2026-08-11: user-scoped — offers belong to the driver, not the deployment
          this.getOfferHistory(effectiveUserId, 20),
          // 2026-05-05: Coach-driven decision intel for the disagreement-learning loop
          effectiveUserId ? this.getCoachOfferDecisions(effectiveUserId, 20) : Promise.resolve({ decisions: [], stats: null }),
          // 2026-05-26: Coach self-context — read its own prior memos and system notes
          effectiveUserId ? this.getCoachMemosForContext(effectiveUserId) : Promise.resolve([]),
          effectiveUserId ? this.getCoachSystemNotesForContext(effectiveUserId) : Promise.resolve([]),
          // 2026-08-17: longitudinal offer patterns (per user, 180-day window)
          effectiveUserId ? this.getOfferPatterns(effectiveUserId) : Promise.resolve(null),
        ]);
        offerPatterns = patterns;
        marketIntelligence = intel;
        userNotes = notes;
        driverData = driver;
        offerRules = await this.getOfferRules(effectiveUserId, driverData.profile);
        offerData = offers || { offers: [], stats: null };
        coachOfferDecisions = coachDecisions || { decisions: [], stats: null };
        coachMemos = memos || [];
        coachSystemNotes = sysNotes || [];
      }

      const context = {
        snapshot,
        eventUpdates: await readCoachEventFollowup(sourceSnapshot, briefing, authenticatedUserId, coachSnapshot),
        ...(coachSnapshot && { sourceSnapshot, savedContextSource }),
        strategy,
        briefing,
        smartBlocks,
        feedback,
        venueData,
        actions: driverActions,
        marketIntelligence,
        userNotes,
        driverProfile: driverData.profile,
        driverVehicle: driverData.vehicle,
        offerRules,
        offerHistory: offerData,  // 2026-02-16: Offer log for coach
        offerPatterns,            // 2026-08-17: per-user offer patterns (time/day/area/product/month)
        coachOfferDecisions,      // 2026-05-05: Coach-driven decision intel
        coachMemos,               // 2026-05-26: Coach's own prior memos about this driver
        coachSystemNotes,         // 2026-05-26: Coach's system-level observations for this driver
        status: coachSnapshot ? 'coach_context' : this._determineStatus(snapshot, strategy, briefing, smartBlocks),
      };
      return { ...context, progress: getCoachContextProgress(context) };
    } catch (error) {
      console.error('[COACH] getCompleteContext error:', error);
      return {
        snapshot: null,
        strategy: null,
        briefing: {},
        smartBlocks: [],
        feedback: { venue_feedback: [], strategy_feedback: [] },
        venueData: [],
        actions: [],
        marketIntelligence: { marketPosition: null, intelligence: [] },
        userNotes: [],
        driverProfile: null,
        driverVehicle: null,
        offerRules: { source_state: 'read_failed', config: null },
        offerHistory: { offers: [], stats: null },
        coachOfferDecisions: { decisions: [], stats: null },
        coachMemos: [],
        coachSystemNotes: [],
        status: 'error',
      };
    }
  }

  /**
   * Determine context readiness status
   * @private
   */
  _determineStatus(snapshot, strategy, briefing, smartBlocks) {
    if (!snapshot) return 'missing_snapshot';
    const strategyState = strategyContextState(strategy, briefing);
    if (strategyState === 'read_failed') return 'strategy_read_failed';
    if (strategyState === 'failed') return 'strategy_failed';
    if (briefing?.source_state === 'read_failed') return 'briefing_read_failed';
    if (briefing?.status === 'error' || briefing?.readiness?.failed) return 'briefing_failed';
    if (getCoachContextProgress({ snapshot }).snapshot.state !== 'complete') return 'partial_snapshot';
    if (!strategy) return 'pending_strategy';
    if (!strategy.strategy_for_now) return 'pending_strategy';
    if (strategyState !== 'complete') return 'partial_strategy';
    if (!briefing?.readiness?.ready) return 'pending_briefing';
    if (smartBlocks.length === 0) return 'pending_blocks';
    return 'ready';
  }

  /** @private */
  _relativeAge(date) {
    const ms = Date.now() - new Date(date).getTime();
    const mins = Math.floor(ms / 60000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(date).toISOString().slice(0, 10);
  }

  /**
   * Format context for AI prompt - FULL SCHEMA ACCESS
   * All available data organized by category for the Coach
   * @param {Object} context - Context from getCompleteContext
   * @returns {string} Formatted context string for AI prompt
   */
  formatContextForPrompt(context) {
    const {
      snapshot,
      strategy,
      briefing,
      smartBlocks,
      feedback,
      venueData,
      actions,
      marketIntelligence,
      userNotes,
      driverProfile,
      driverVehicle,
      coachMemos,
      coachSystemNotes,
      status
    } = context;

    let prompt = '';

    // ========== DRIVER PROFILE (Who is this driver?) ==========
    if (driverProfile) {
      prompt += `\n\n=== DRIVER PROFILE ===`;
      const displayName = driverProfile.driver_nickname || driverProfile.first_name || 'Driver';
      prompt += `\nName: ${displayName} ${driverProfile.last_name || ''}`.trim();
      prompt += `\n📧 Email: ${driverProfile.email}`;
      if (driverProfile.phone) prompt += `\n📱 Phone: ${driverProfile.phone}`;

      // Home location
      if (driverProfile.city && driverProfile.state_territory) {
        prompt += `\n🏠 Home: ${driverProfile.city}, ${driverProfile.state_territory}`;
        if (driverProfile.home_timezone) prompt += ` (${driverProfile.home_timezone})`;
      }
      if (driverProfile.market) prompt += `\n📍 Market: ${driverProfile.market}`;

      // Rideshare platforms from JSON array
      if (driverProfile.rideshare_platforms && Array.isArray(driverProfile.rideshare_platforms)) {
        const platformNames = driverProfile.rideshare_platforms.map(p =>
          p.charAt(0).toUpperCase() + p.slice(1)
        );
        if (platformNames.length > 0) {
          prompt += `\nPlatforms: ${platformNames.join(', ')}`;
        }
      }

      // Vehicle eligibility tiers
      const eligibility = [];
      if (driverProfile.elig_economy) eligibility.push('Economy (UberX/Lyft)');
      if (driverProfile.elig_xl) eligibility.push('XL (6+ seats)');
      if (driverProfile.elig_xxl) eligibility.push('XXL');
      if (driverProfile.elig_comfort) eligibility.push('Comfort');
      if (driverProfile.elig_luxury_sedan) eligibility.push('Black/Luxury Sedan');
      if (driverProfile.elig_luxury_suv) eligibility.push('Black SUV');
      if (eligibility.length > 0) {
        prompt += `\n🎖️ Eligible Tiers: ${eligibility.join(', ')}`;
      }

      // Vehicle attributes
      const attrs = [];
      if (driverProfile.attr_electric) attrs.push('Electric Vehicle');
      if (driverProfile.attr_green) attrs.push('Hybrid/Green');
      if (driverProfile.attr_wav) attrs.push('Wheelchair Accessible');
      if (driverProfile.attr_ski) attrs.push('Ski rack / winter ready');
      if (driverProfile.attr_car_seat) attrs.push('Child safety seat');
      if (attrs.length > 0) {
        prompt += `\nVehicle Features: ${attrs.join(', ')}`;
      }

      // Service preferences
      prompt += `\n⭐ Service Prefs: ${formatDriverServicePreferences(driverProfile)}`;
      prompt += `\nWork preferences: ${formatDriverEconomics(driverProfile)}`;
    }

    // ========== VEHICLE INFO ==========
    if (driverVehicle) {
      prompt += `\n\n🚙 VEHICLE: ${driverVehicle.year} ${driverVehicle.make} ${driverVehicle.model}`;
      if (driverVehicle.color) prompt += ` (${driverVehicle.color})`;
      if (driverVehicle.seatbelts) prompt += `\n   Capacity: ${driverVehicle.seatbelts} passengers`;
    }

    // ========== COACH MEMORY (2026-05-26: Coach's own prior notes) ==========
    {
      const hasSystemNotes = coachSystemNotes?.length > 0;
      const hasMemos = coachMemos?.length > 0;
      prompt += `\n\n=== COACH MEMORY (read-only, your own prior notes about this driver) ===`;

      if (!hasSystemNotes && !hasMemos) {
        prompt += `\n   (No prior memos for this driver yet.)`;
      }

      if (hasSystemNotes) {
        prompt += `\n\n📋 SYSTEM OBSERVATIONS (${coachSystemNotes.length}):`;
        coachSystemNotes.forEach(n => {
          const age = this._relativeAge(n.created_at);
          const desc = (n.description || '').substring(0, 280);
          prompt += `\n   [P${n.priority}] ${n.title} — ${desc}${n.description?.length > 280 ? '…' : ''}  (${age})`;
        });
      }

      if (hasMemos) {
        prompt += `\n\n📝 COACH MEMOS (${coachMemos.length}):`;
        coachMemos.forEach(m => {
          const age = this._relativeAge(m.created_at);
          const body = (m.detail || '').substring(0, 280);
          prompt += `\n   [${m.priority}] ${m.title} — ${body}${m.detail?.length > 280 ? '…' : ''}  (${age})`;
        });
      }
    }

    // ========== SNAPSHOT DATA (Location, Time, Weather, Air Quality) ==========
    if (snapshot) {
      prompt += `\n\n=== CURRENT LOCATION & TIME CONTEXT ===`;
      prompt += `\n📍 Location: ${snapshot.location_display || `${snapshot.city}, ${snapshot.state}`}`;
      const coords = normalizeCoordinates(snapshot.lat, snapshot.lng);
      if (coords) prompt += `\n   Coordinates: ${formatCoordinate(coords.lat)},${formatCoordinate(coords.lng)}`;
      prompt += `\n🕐 Time: ${snapshot.day_of_week}, ${dayPartLabel(snapshot.day_part) || snapshot.day_part}`;
      if (snapshot.hour != null) prompt += ` (${snapshot.hour}:00)`;
      if (snapshot.is_weekend) prompt += ` [WEEKEND]`;
      prompt += `\n🌍 Timezone: ${snapshot.timezone}`;
      prompt += `\n   Observation captured: ${contextTimestamp(snapshot.created_at) || 'unknown time'}; this is not continuous tracking.`;

      // Weather
      if (snapshot.weather) {
        prompt += `\n\n🌤️  WEATHER CONDITIONS`;
        prompt += `\n   Temperature: ${snapshot.weather.tempF ?? snapshot.weather.temp ?? 'N/A'}°F`;
        prompt += `\n   Conditions: ${snapshot.weather.conditions || snapshot.weather.condition || 'N/A'}`;
        const wind = weatherWind(snapshot.weather);
        if (wind) prompt += `\n   Wind: ${wind}`;
      }

      // Air Quality
      if (snapshot.air) {
        prompt += `\n\n💨 AIR QUALITY`;
        prompt += `\n   AQI: ${snapshot.air.aqi || 'N/A'} (${snapshot.air.category || 'N/A'})`;
        if (snapshot.air.pollutants) prompt += `\n   Pollutants: ${JSON.stringify(snapshot.air.pollutants).substring(0, 100)}`;
      }

      if (context.savedContextSource) {
        prompt += `\n\n=== HISTORICAL SAVED GUIDANCE SOURCE ===\n${JSON.stringify(context.savedContextSource)}`;
        prompt += '\nThe following saved Briefing, Strategy and venue data belong to that original source, not the current Coach observation. Different geography does not establish local conditions here. Saved venue distance/drive time describe the old origin; do not reuse them as current travel estimates.';
      }

      // Airport Conditions - now in briefings.airport_conditions (not snapshot)
      // 2026-01-14: airport_context dropped from snapshots, get from briefing if passed
      if (briefing?.airport_conditions?.airports && briefing.airport_conditions.airports.length > 0) {
        prompt += `\n\n✈️  SAVED AIRPORT CONDITIONS (source's 30-mile radius)`;
        briefing.airport_conditions.airports.slice(0, 3).forEach(a => {
          prompt += `\n   ${a.name || 'Unknown'} (${a.code || 'N/A'}): ${a.distance_miles?.toFixed(1) || 'N/A'}mi`;
          if (a.delays) prompt += ` - DELAYS: ${a.delays}`;
          if (a.closures) prompt += ` - CLOSURES: ${a.closures}`;
        });
      }

      // Holiday — 2026-07-06: from briefings.holiday (verified detection only;
      // errorMarker/failed sections never claim a holiday)
      if (briefing?.holiday?.is_holiday === true && !briefing.holiday._generationFailed) {
        prompt += `\n\n🎉 SAVED SOURCE SPECIAL DATE: ${briefing.holiday.holiday}`;
      }
    }

    // ========== STRATEGY ==========
    if (strategy) {
      prompt += `\n\nStrategy status: ${describeStrategyStatus(strategy, briefing)}`;
      if (strategy.strategy_for_now) {
        prompt += `\n\n=== SAVED STRATEGY (use its timestamp and state) ===\n${strategy.strategy_for_now}`;
      }
    } else if (status === 'pending_strategy') {
      prompt += `\n\n⏳ AI strategy is generating...`;
    }

    // ========== COMPREHENSIVE BRIEFING (API Data + Perplexity + GPT-5) ==========
    if (briefing && Object.keys(briefing).length > 0) {
      // Saved API observations retain the Briefing's original generation time.
      if (briefing.weather_current) {
        prompt += `\n\n🌤️  SAVED BRIEFING WEATHER (from Google Weather API)`;
        const w = briefing.weather_current;
        prompt += `\n   Current: ${weatherTemperature(w)}`;
        prompt += `\n   Conditions: ${w.conditions || 'N/A'}`;
        if (Number.isFinite(w.humidity)) prompt += `\n   Humidity: ${w.humidity}%`;
        const wind = weatherWind(w);
        if (wind) prompt += `\n   Wind: ${wind}`;
      }

      if (briefing.weather_forecast?.length > 0) {
        prompt += `\n   Forecast (next 6h): `;
        briefing.weather_forecast.slice(0, 3).forEach((h, i) => {
          prompt += `${i > 0 ? ' | ' : ''}${weatherTemperature(h)} `;
        });
      }

      if (briefing.traffic_conditions) {
        prompt += `\n\nSAVED BRIEFING TRAFFIC CONDITIONS`;
        prompt += `\n   Level: ${briefing.traffic_conditions.congestionLevel || 'N/A'}`;
        prompt += `\n   Summary: ${briefing.traffic_conditions.summary || 'N/A'}`;
        if (briefing.traffic_conditions.incidents?.length > 0) {
          prompt += `\n   Incidents (${briefing.traffic_conditions.incidents.length}):`;
          briefing.traffic_conditions.incidents.slice(0, 2).forEach(inc => {
            prompt += `\n     - ${inc.description?.substring(0, 80) || 'Unknown'}`;
          });
        }
      }

      if (briefing.briefing_news?.items?.length > 0 || briefing.briefing_news?.filtered?.length > 0) {
        prompt += `\n\nRIDESHARE NEWS & EVENTS (from SerpAPI + Gemini)`;
        const newsItems = briefing.briefing_news.filtered || briefing.briefing_news.items || [];
        newsItems.slice(0, 3).forEach((item, i) => {
          prompt += `\n   ${i + 1}. ${item.title?.substring(0, 100) || 'Unknown'}`;
          if (item.impact) prompt += ` [${item.impact}]`;
          if (item.summary) prompt += `\n      ${item.summary.substring(0, 100)}...`;
        });
      }

      if (briefing.briefing_events?.length > 0) {
        prompt += `\n\n🎉 LOCAL EVENTS (concerts, games, parades, etc.)`;
        briefing.briefing_events.slice(0, 3).forEach((evt, i) => {
          const name = typeof evt === 'string' ? evt : evt.name || evt.title || 'Unknown';
          prompt += `\n   ${i + 1}. ${name.substring(0, 80)}`;
        });
      }

    }

    // ========== SMART BLOCKS (Location Recommendations) ==========
    if (smartBlocks && smartBlocks.length > 0) {
      prompt += `\n\n📍 SAVED RECOMMENDED LOCATIONS (Top ${Math.min(smartBlocks.length, 6)})`;
      smartBlocks.slice(0, 6).forEach((block, i) => {
        prompt += `\n   ${i + 1}. ${block.name}`;
        if (block.distance_miles != null) prompt += ` - ${block.distance_miles.toFixed(1)}mi`;
        if (block.drive_minutes != null) prompt += `, ${block.drive_minutes}min`;
        if (block.value_grade) prompt += ` [${block.value_grade} value]`;

        if (block.has_event && block.event_summary) {
          prompt += `\n       🎉 EVENT: ${block.event_summary.substring(0, 80)}`;
        }

        if (block.pro_tips?.length > 0) {
          prompt += `\n       💡 Tip: ${block.pro_tips[0].substring(0, 80)}`;
        }
      });
    } else if (status === 'pending_blocks') {
      prompt += `\n\n⏳ Location recommendations are being generated...`;
    }

    // ========== FEEDBACK DATA (Cross-driver learning) ==========
    if (feedback && (feedback.venue_feedback?.length > 0 || feedback.strategy_feedback?.length > 0)) {
      prompt += `\n\n👍 DRIVER FEEDBACK (Community)`;
      if (feedback.venue_feedback?.length > 0) {
        const thumbsUp = feedback.venue_feedback.filter(f => f.sentiment === 'up').length;
        const thumbsDown = feedback.venue_feedback.filter(f => f.sentiment === 'down').length;
        prompt += `\n   Venue Votes: ${thumbsUp} up, ${thumbsDown} down`;
      }
      if (feedback.strategy_feedback?.length > 0) {
        const thumbsUp = feedback.strategy_feedback.filter(f => f.sentiment === 'up').length;
        const thumbsDown = feedback.strategy_feedback.filter(f => f.sentiment === 'down').length;
        prompt += `\n   Strategy Votes: ${thumbsUp} up, ${thumbsDown} down`;
      }
    }

    // ========== DRIVER ACTIONS (Session history) ==========
    if (actions && actions.length > 0) {
      const dwell = actions.find(a => a.dwell_ms);
      if (dwell) {
        prompt += `\n\n⏱️  SESSION ACTIVITY`;
        prompt += `\n   Last action dwell: ${(dwell.dwell_ms / 1000).toFixed(1)}s`;
      }
    }

    // ========== MARKET INTELLIGENCE (Research-backed insights) ==========
    if (marketIntelligence?.marketPosition) {
      const mp = marketIntelligence.marketPosition;
      prompt += `\n\n=== MARKET INTELLIGENCE ===`;
      prompt += `\n MARKET POSITION`;
      prompt += `\n   Market: ${mp.market_anchor || 'Unknown'}`;
      prompt += `\n   Region Type: ${mp.region_type || 'Unknown'}`;
      if (mp.deadhead_risk) {
        prompt += `\n   Deadhead Risk: ${mp.deadhead_risk.level.toUpperCase()} (${mp.deadhead_risk.score}/100)`;
        prompt += `\n   ${mp.deadhead_risk.description}`;
      }
    }

    if (marketIntelligence?.intelligence?.length > 0) {
      prompt += `\n\nMARKET KNOWLEDGE BASE (${marketIntelligence.intelligence.length} items)`;

      // Group by intel_type for better organization
      const byType = {};
      marketIntelligence.intelligence.forEach(intel => {
        const type = intel.intel_type || 'general';
        if (!byType[type]) byType[type] = [];
        byType[type].push(intel);
      });

      // Format each type
      const typeLabels = {
        algorithm: '⚙️ Algorithm Mechanics',
        strategy: 'Strategy Insights',
        zone: '📍 Zone Intelligence',
        timing: '⏰ Timing Patterns',
        regulatory: '📋 Regulations',
        airport: '✈️ Airport Tips',
        safety: '🛡️ Safety Info',
        general: '📖 General Knowledge'
      };

      for (const [type, items] of Object.entries(byType)) {
        prompt += `\n\n${typeLabels[type] || type.toUpperCase()}:`;
        items.slice(0, 5).forEach(intel => {
          prompt += `\n   • ${intel.title}`;
          if (intel.summary) {
            prompt += `\n     ${intel.summary.substring(0, 120)}`;
          }
        });
      }
    }

    // ========== USER NOTES (Coach memory about this user) ==========
    if (userNotes?.length > 0) {
      prompt += `\n\n=== YOUR NOTES ABOUT THIS DRIVER ===`;
      prompt += `\n📝 You have ${userNotes.length} saved note(s) about this user:`;

      userNotes.slice(0, 10).forEach((note, i) => {
        const noteIcon = {
          preference: '⭐',
          insight: '💡',
          tip: '💬',
          feedback: '👍',
          pattern: '🔄',
          market_update: '📰'
        }[note.note_type] || '📝';

        prompt += `\n   ${noteIcon} [${note.note_type}] ${note.title || 'Note'}`;
        prompt += `\n      ${note.content.substring(0, 150)}${note.content.length > 150 ? '...' : ''}`;
        if (note.is_pinned) prompt += ` [PINNED]`;
      });

      prompt += `\n\n   Use these notes to personalize your advice. You can reference them naturally.`;
    }

    // ========== OFFER ANALYZER HISTORY ==========
    // Recent automatically recorded quick/deep evidence, separate from Saved Offers.
    const { offerHistory } = context;
    if (offerHistory?.stats && offerHistory.stats.total > 0) {
      const s = offerHistory.stats;
      prompt += `\n\n=== OFFER ANALYZER HISTORY ===`;
      prompt += `\nStats (last ${s.total} offers):`;
      prompt += `\n   Accept rate: ${s.accept_rate_pct}% (${s.accepted} accepted, ${s.rejected} rejected)`;
      if (s.avg_per_mile) prompt += `\n   Avg $/mile: $${s.avg_per_mile}`;
      prompt += `\n   Avg response time: ${s.avg_response_ms}ms`;
      if (s.overrides > 0) {
        prompt += `\n   Driver overrides: ${s.overrides} (driver disagreed with AI ${s.overrides} time${s.overrides > 1 ? 's' : ''})`;
      }

      prompt += `\n\n   Recent offers:`;
      offerHistory.offers.slice(0, 5).forEach((offer, i) => {
        const price = offer.price != null ? `$${Number(offer.price).toFixed(2)}` : '?';
        const miles = offer.total_miles != null ? `${Number(offer.total_miles).toFixed(1)}mi` : '?';
        const pm = offer.per_mile != null ? `$${Number(offer.per_mile).toFixed(2)}/mi` : '';
        const override = offer.user_override ? ` [DRIVER OVERRIDE: ${offer.user_override}]` : '';
        const time = offer.observed_at || contextTimestamp(offer.created_at) || 'unknown time';
        prompt += `\n   ${i + 1}. ${offer.decision} ${price}/${miles} ${pm} (${time}; ${offer.observed_at_source || 'created_at'})${override}`;
        prompt += `\n      Driver-reported outcome: ${offer.outcome?.driver_decision || 'unknown'} (does not establish an active trip)`;
      });

      prompt += `\n\n   Use offer patterns to advise on positioning, timing, and offer strategy.`;
    }

    // ========== OFFER PATTERNS (2026-08-17) ==========
    // Longitudinal, per-user aggregation over offer_intelligence ⟕ offer_outcomes —
    // "location/daypart/dow/time/seasonality awareness for better steering" (Melody).
    if (context.offerPatterns?.rows?.length) {
      prompt += formatOfferPatterns(context.offerPatterns.rows, {
        total: context.offerPatterns.total,
        windowDays: context.offerPatterns.windowDays,
      });
    }

    // ========== COACH-LOGGED DECISIONS (2026-05-05) ==========
    // The disagreement-learning loop: where the Coach's call differs from
    // Melody's actual decision. This is the "personal why" intelligence —
    // when she overrides ACCEPT → Rejected (or REJECT → Accepted), the
    // user_reasoning field captures her reasoning so future advice adapts.
    const { coachOfferDecisions } = context;
    if (coachOfferDecisions?.stats && coachOfferDecisions.stats.total > 0) {
      const cs = coachOfferDecisions.stats;
      prompt += `\n\n=== COACH DECISION LOG (your interactive offers) ===`;
      prompt += `\nLast ${cs.total} chat-logged decisions; ${cs.with_verdict} have a final user verdict.`;
      if (cs.with_verdict > 0) {
        prompt += `\n   Driver disagreement rate: ${cs.disagree_rate_pct}% (${cs.disagreed} of ${cs.with_verdict})`;
      }

      prompt += `\n\n   Recent decisions:`;
      coachOfferDecisions.decisions.slice(0, 5).forEach((d, i) => {
        const fare = d.fare_amount != null ? `$${Number(d.fare_amount).toFixed(2)}` : '?';
        const pm = d.dollar_per_mile != null ? ` $${Number(d.dollar_per_mile).toFixed(2)}/mi` : '';
        const dh = d.deadhead_risk ? ` ${d.deadhead_risk}-deadhead` : '';
        const ai = d.ai_recommendation || '?';
        const usr = d.user_decision ? ` → driver: ${d.user_decision}` : ' → no verdict yet';
        const why = d.user_reasoning ? ` ("${d.user_reasoning.slice(0, 80)}${d.user_reasoning.length > 80 ? '…' : ''}")` : '';
        const time = new Date(d.created_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        prompt += `\n   ${i + 1}. ${d.platform || '?'} ${d.ride_tier || ''} ${fare}${pm}${dh} — coach: ${ai}${usr}${why} (${time})`;
      });

      prompt += `\n\n   Use these patterns to refine your future recommendations. When the driver overrides`;
      prompt += `\n   you, the user_reasoning is the learning signal — adjust your future advice.`;
    }

    // ========== DATA AVAILABILITY SUMMARY ==========
    prompt += `\n\n📋 DATA ACCESS SUMMARY`;
    prompt += `\n   ✓ Driver Profile: ${driverProfile ? `${driverProfile.first_name} ${driverProfile.last_name}` : 'Not registered'}`;
    prompt += `\n   ✓ Vehicle: ${driverVehicle ? `${driverVehicle.year} ${driverVehicle.make} ${driverVehicle.model}` : 'Not set'}`;
    prompt += `\n   Snapshot: ${context.progress?.snapshot?.state || 'Unverified'} — observed ${contextTimestamp(snapshot?.created_at) || 'unknown time'}`;
    prompt += `\n   Strategy: ${describeStrategyStatus(strategy, briefing)}`;
    // 2026-09-11 (desktop-coach-review item 4): derived from status/generated_at/readiness.
    prompt += `\n   ✓ Briefing: ${describeBriefingStatus(briefing)}`;
    prompt += `\n   ✓ Smart Blocks: ${smartBlocks?.length || 0} venues`;
    prompt += `\n   ✓ Feedback: ${feedback?.venue_feedback?.length || 0} venue votes`;
    prompt += `\n   ✓ Actions: ${actions?.length || 0} recorded`;
    prompt += `\n   ✓ Market Intel: ${marketIntelligence?.intelligence?.length || 0} items`;
    prompt += `\n   ✓ User Notes: ${userNotes?.length || 0} notes`;
    prompt += `\n   Offer Log: ${offerHistory?.source_state === 'read_failed' ? 'Read failed — no claim about offer availability' : `${offerHistory?.offers?.length || 0} stored rows in the recent ${offerHistory?.limit ?? 20}-offer window`}`;
    prompt += `\n   ✓ Coach System Notes: ${coachSystemNotes?.length || 0} observations`;
    prompt += `\n   ✓ Coach Memos: ${coachMemos?.length || 0} memos`;
    prompt += `\n   Status: ${status}`;

    return prompt;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // OFFER HISTORY - Siri Shortcuts ride offer analysis log
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Get offer analysis history for AI Coach context.
   * 2026-02-17: Migrated to offer_intelligence — structured columns, no more JSONB unpacking.
   * 2026-08-11: Scoped to the requesting user. The unscoped version predates
   * offer_intelligence.user_id (added 2026-07-03) and leaked every driver's
   * offers (addresses, prices) into every Coach prompt once the app went
   * multi-user. No user → no history — never the global log.
   *
   * @param {string|null} userId - Owner of the offers; required for any rows
   * @param {number} limit - Max offers to retrieve (default 20)
   * @returns {Promise<Object>} { offers: Array, stats: Object }
   */
  async getOfferHistory(userId, limit = 20) {
    const windowLimit = Math.min(50, Math.max(1, Number.isInteger(limit) ? limit : 20));
    if (!userId) {
      console.warn('[COACH] getOfferHistory: no userId — returning empty history (offers are per-user)');
      return { offers: [], stats: null, source_state: 'unavailable', limit: windowLimit };
    }
    try {
      // Quick/deep work can finish out of order. Only a numeric integer sensor
      // request time is an observation receipt; malformed/legacy values use the
      // recorded row time explicitly, never a parsed string or invented date.
      const observedAt = sql`CASE WHEN jsonb_typeof(${offer_intelligence.parsed_data_json}->'request_at') = 'number'
        AND ${offer_intelligence.parsed_data_json}->>'request_at' ~ '^[0-9]{1,16}([.]0+)?$'
        THEN CASE WHEN (${offer_intelligence.parsed_data_json}->>'request_at')::numeric <= 8640000000000000
          THEN to_timestamp((${offer_intelligence.parsed_data_json}->>'request_at')::double precision / 1000)
          ELSE ${offer_intelligence.created_at} END
        ELSE ${offer_intelligence.created_at} END`;
      const rows = await db
        .select({ offer: offer_intelligence, outcome: offer_outcomes })
        .from(offer_intelligence)
        .leftJoin(offer_outcomes, and(eq(offer_outcomes.offer_intelligence_id, offer_intelligence.id),
          eq(offer_outcomes.user_id, offer_intelligence.user_id)))
        .where(and(eq(offer_intelligence.user_id, userId), isNull(offer_intelligence.removed_at)))
        .orderBy(desc(observedAt), desc(offer_intelligence.created_at), desc(offer_intelligence.id))
        .limit(windowLimit);
      const history = rows.map(({ offer, outcome }) => {
        const requestAt = offer.parsed_data_json?.request_at;
        const hasObservation = typeof requestAt === 'number' && Number.isSafeInteger(requestAt) &&
          requestAt >= 0 && requestAt <= 8640000000000000;
        return { ...offer, outcome: outcome ?? null,
          observed_at: contextTimestamp(hasObservation ? new Date(requestAt) : offer.created_at),
          observed_at_source: hasObservation ? 'request_at' : 'created_at' };
      });

      if (history.length === 0) {
        return { offers: [], stats: null, source_state: 'available', limit: windowLimit };
      }

      const accepted = history.filter(h => h.decision === 'ACCEPT');
      const rejected = history.filter(h => h.decision === 'REJECT');
      const overrides = history.filter(h => h.user_override != null);
      const perMileValues = history
        .map(h => h.per_mile == null ? null : Number(h.per_mile))
        .filter(v => v != null && Number.isFinite(v) && v >= 0);

      const stats = {
        total: history.length,
        accepted: accepted.length,
        rejected: rejected.length,
        accept_rate_pct: Math.round((accepted.length / history.length) * 100),
        overrides: overrides.length,
        avg_per_mile: perMileValues.length > 0
          ? (perMileValues.reduce((a, b) => a + b, 0) / perMileValues.length).toFixed(2)
          : null,
        avg_response_ms: Math.round(
          history.reduce((sum, h) => sum + (h.response_time_ms || 0), 0) / history.length
        ),
      };

      console.log(`[COACH] getOfferHistory: ${history.length} offers, ${stats.accept_rate_pct}% accept rate`);
      // 2026-07-06: normalize legacy daypart keys in historical rows so LLM/
      // analytics consumers see one taxonomy (raw value passes through only if
      // it's not a known key — stored data, not a fabrication).
      const offers = history.map(h => ({
        ...h,
        day_part: h.day_part ? (normalizeDayPartKey(h.day_part) ?? h.day_part) : null,
      }));
      return { offers, stats, source_state: 'available', limit: windowLimit };
    } catch (error) {
      console.error('[COACH] getOfferHistory error:', error);
      return { offers: [], stats: null, source_state: 'read_failed', limit: windowLimit };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // COACH OFFER DECISIONS (2026-05-05) — driver-decision intel from chat tab
  // Read+write companion to offer_intelligence: only offers Melody actively
  // reviewed and committed a verdict on, with screenshot + reasoning.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Get the driver's recent decision history (with optional Coach-disagreement stats).
   * Used by getCompleteContext to inject the learning signal into the system prompt.
   */
  /**
   * 2026-08-17: Per-user offer PATTERNS for the Coach — aggregation over the driver's
   * offer_intelligence rows (⟕ offer_outcomes) in the last 180 days by time of day,
   * weekday, pickup area, product, and month. Rows: { dim, key, n, accept_pct, avg_pm,
   * taken, reported, avg_earned }. Rendered by server/lib/offers/offer-patterns.js. Read-only.
   * Fail-soft: any error → null (the Coach simply has no pattern block).
   */
  async getOfferPatterns(userId, windowDays = 180) {
    if (!userId) return null;
    try {
      const result = await db.execute(sql`
        WITH mine AS (
          SELECT oi.decision, oi.per_mile, oi.day_part, oi.day_of_week, oi.product_type,
                 oi.pickup_address, oi.local_date,
                 oo.driver_decision,
                 -- The generated total is zero even when every money component
                 -- is NULL. Only explicitly reported earnings enter the average;
                 -- an actual reported zero remains a valid observation.
                 CASE WHEN oo.driver_decision IN ('Accepted', 'Completed')
                   AND (oo.actual_pay IS NOT NULL OR oo.reimbursements IS NOT NULL
                     OR oo.extras IS NOT NULL OR oo.other IS NOT NULL)
                   THEN oo.total_earned END AS reported_earned
          FROM offer_intelligence oi
          LEFT JOIN offer_outcomes oo ON oo.offer_intelligence_id = oi.id AND oo.user_id = oi.user_id
          WHERE oi.user_id = ${userId}
            AND oi.removed_at IS NULL
            AND oi.decision IN ('ACCEPT', 'REJECT')
            AND oi.created_at > NOW() - (${windowDays} || ' days')::interval
        ),
        agg AS (
          SELECT 'day_part' AS dim, day_part::text AS key, count(*)::int AS n,
                 round(100.0 * avg((decision = 'ACCEPT')::int))::int AS accept_pct,
                 round(avg(per_mile)::numeric, 2) AS avg_pm,
                 count(*) FILTER (WHERE driver_decision IN ('Accepted', 'Completed'))::int AS taken,
                 count(reported_earned)::int AS reported,
                 round(avg(reported_earned)::numeric, 2) AS avg_earned
          FROM mine WHERE day_part IS NOT NULL GROUP BY day_part
          UNION ALL
          SELECT 'dow', day_of_week::text, count(*)::int,
                 round(100.0 * avg((decision = 'ACCEPT')::int))::int,
                 round(avg(per_mile)::numeric, 2),
                 count(*) FILTER (WHERE driver_decision IN ('Accepted', 'Completed'))::int,
                 count(reported_earned)::int,
                 round(avg(reported_earned)::numeric, 2)
          FROM mine WHERE day_of_week IS NOT NULL GROUP BY day_of_week
          UNION ALL
          SELECT 'city', trim(split_part(pickup_address, ',', -1)), count(*)::int,
                 round(100.0 * avg((decision = 'ACCEPT')::int))::int,
                 round(avg(per_mile)::numeric, 2),
                 count(*) FILTER (WHERE driver_decision IN ('Accepted', 'Completed'))::int,
                 count(reported_earned)::int,
                 round(avg(reported_earned)::numeric, 2)
          FROM mine WHERE pickup_address IS NOT NULL AND pickup_address <> '' GROUP BY 2
          UNION ALL
          SELECT 'product', product_type, count(*)::int,
                 round(100.0 * avg((decision = 'ACCEPT')::int))::int,
                 round(avg(per_mile)::numeric, 2),
                 count(*) FILTER (WHERE driver_decision IN ('Accepted', 'Completed'))::int,
                 count(reported_earned)::int,
                 round(avg(reported_earned)::numeric, 2)
          FROM mine WHERE product_type IS NOT NULL GROUP BY product_type
          UNION ALL
          SELECT 'month', substr(local_date, 1, 7), count(*)::int,
                 round(100.0 * avg((decision = 'ACCEPT')::int))::int,
                 round(avg(per_mile)::numeric, 2),
                 count(*) FILTER (WHERE driver_decision IN ('Accepted', 'Completed'))::int,
                 count(reported_earned)::int,
                 round(avg(reported_earned)::numeric, 2)
          FROM mine WHERE local_date IS NOT NULL GROUP BY 2
        )
        SELECT dim, key, n, accept_pct, avg_pm, taken, reported, avg_earned,
               (SELECT count(*)::int FROM mine) AS total
        FROM agg WHERE key IS NOT NULL AND key <> ''
        ORDER BY dim, n DESC
      `);
      const rows = result.rows || [];
      if (!rows.length) return null;
      const total = Number(rows[0].total) || 0;
      return {
        rows: rows.map((r) => ({
          dim: r.dim, key: r.key, n: Number(r.n),
          accept_pct: r.accept_pct == null ? null : Number(r.accept_pct),
          avg_pm: r.avg_pm == null ? null : Number(r.avg_pm),
          taken: Number(r.taken) || 0,
          reported: Number(r.reported) || 0,
          avg_earned: r.avg_earned == null ? null : Number(r.avg_earned),
        })),
        total,
        windowDays,
      };
    } catch (err) {
      console.warn(`[COACH] getOfferPatterns failed (${err.message}) — no pattern block`);
      return null;
    }
  }

  async getCoachOfferDecisions(userId, limit = 20) {
    if (!userId) return { decisions: [], stats: null };

    try {
      const decisions = await db
        .select()
        .from(coach_offer_decisions)
        .where(eq(coach_offer_decisions.user_id, userId))
        .orderBy(desc(coach_offer_decisions.created_at))
        .limit(limit);

      if (decisions.length === 0) {
        return { decisions: [], stats: null };
      }

      // Disagreement is the learning signal: AI said ACCEPT but driver Rejected, or vice-versa.
      // user_decision is Title-case lifecycle; ai_recommendation is ALL CAPS binary.
      const decisionsWithVerdict = decisions.filter(d => d.user_decision != null);
      const disagreed = decisionsWithVerdict.filter(d => {
        const ai = d.ai_recommendation;
        const user = d.user_decision;
        if (!ai || !user) return false;
        if (ai === 'ACCEPT' && user === 'Rejected') return true;
        if (ai === 'REJECT' && (user === 'Accepted' || user === 'Completed')) return true;
        if (ai === 'CANCEL' && user !== 'Cancelled') return true;
        return false;
      });

      const stats = {
        total: decisions.length,
        with_verdict: decisionsWithVerdict.length,
        disagreed: disagreed.length,
        disagree_rate_pct: decisionsWithVerdict.length > 0
          ? Math.round((disagreed.length / decisionsWithVerdict.length) * 100)
          : 0
      };

      console.log(`[COACH] getCoachOfferDecisions: ${decisions.length} logged, ${stats.disagreed}/${stats.with_verdict} disagreements`);
      return { decisions, stats };
    } catch (error) {
      console.error('[COACH] getCoachOfferDecisions error:', error);
      return { decisions: [], stats: null };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SNAPSHOT HISTORY - User-level historical data access
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Get snapshot history for a user (enables cross-session learning)
   * @param {string} userId - User ID
   * @param {number} limit - Max snapshots to retrieve
   * @param {Date} since - Only snapshots since this date
   * @returns {Promise<Array>} Array of historical snapshots with strategies
   */
  async getSnapshotHistory(userId, limit = 20, since = null) {
    try {
      if (!userId) return [];

      const conditions = [eq(snapshots.user_id, userId)];
      if (since) {
        conditions.push(gte(snapshots.created_at, since));
      }

      // 2026-07-06: holiday joined from briefings (1:1 — briefings.snapshot_id
      // is unique) and normalized to string|null: name only when a VERIFIED
      // holiday, else null. Preserves downstream consumers' string contract
      // (chat.js snapshot-history prompt).
      const snapshotHistory = (await db
        .select({
          snapshot_id: snapshots.snapshot_id,
          created_at: snapshots.created_at,
          timezone: snapshots.timezone,
          city: snapshots.city,
          state: snapshots.state,
          dow: snapshots.dow,
          hour: snapshots.hour,
          day_part_key: snapshots.day_part_key,
          holiday: briefings.holiday,
          weather: snapshots.weather,
        })
        .from(snapshots)
        .leftJoin(briefings, eq(briefings.snapshot_id, snapshots.snapshot_id))
        .where(and(...conditions))
        .orderBy(desc(snapshots.created_at))
        .limit(limit)
      ).map((row) => ({
        ...row,
        holiday:
          row.holiday && !row.holiday._generationFailed && row.holiday.is_holiday === true
            ? row.holiday.holiday
            : null,
      }));

      // Enrich with strategy status
      const enrichedHistory = await Promise.all(
        snapshotHistory.map(async (snap) => {
          const [strat] = await db
            .select({
              status: strategies.status,
              strategy_for_now: strategies.strategy_for_now,
            })
            .from(strategies)
            .where(eq(strategies.snapshot_id, snap.snapshot_id))
            .limit(1);

          return {
            ...snap,
            had_strategy: !!strat?.strategy_for_now,
            strategy_status: strat?.status || 'none',
          };
        })
      );

      console.log(`[COACH] getSnapshotHistory: Found ${enrichedHistory.length} snapshots for user ${userId.slice(0, 8)}`);
      return enrichedHistory;
    } catch (error) {
      console.error('[COACH] getSnapshotHistory error:', error);
      return [];
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CONVERSATION PERSISTENCE - Full thread memory
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Save a conversation message (user or assistant)
   * @param {Object} messageData - Message data
   * @returns {Promise<Object|null>} Saved message or null
   */
  async saveConversationMessage(messageData) {
    try {
      const {
        user_id,
        snapshot_id,
        conversation_id,
        parent_message_id,
        role,
        content,
        content_type = 'text',
        market_slug,  // For cross-driver learning
        topic_tags = [],
        extracted_tips = [],
        sentiment,
        location_context,
        time_context,
        tokens_in,
        tokens_out,
        model_used
      } = messageData;

      if (!user_id || !conversation_id || !role || !content) {
        console.warn('[COACH] saveConversationMessage: missing required fields');
        return null;
      }

      const [message] = await db
        .insert(coach_conversations)
        .values({
          user_id,
          snapshot_id,
          conversation_id,
          parent_message_id,
          role,
          content,
          content_type,
          market_slug,  // For cross-driver learning
          topic_tags,
          extracted_tips,
          sentiment,
          location_context,
          time_context,
          tokens_in,
          tokens_out,
          model_used,
        })
        .returning();

      console.log(`[COACH] Saved conversation message: ${message.id} (${role})`);
      return message;
    } catch (error) {
      console.error('[COACH] saveConversationMessage error:', error);
      return null;
    }
  }

  /**
   * Get conversation history for a user
   * @param {string} userId - User ID
   * @param {string} conversationId - Specific conversation (optional)
   * @param {number} limit - Max messages to retrieve
   * @returns {Promise<Array>} Array of messages
   */
  async getConversationHistory(userId, conversationId = null, limit = 100) {
    try {
      if (!userId) return [];

      const conditions = [eq(coach_conversations.user_id, userId)];
      if (conversationId) {
        conditions.push(eq(coach_conversations.conversation_id, conversationId));
      }

      const messages = await db
        .select()
        .from(coach_conversations)
        .where(and(...conditions))
        .orderBy(asc(coach_conversations.created_at))
        .limit(limit);

      console.log(`[COACH] getConversationHistory: Found ${messages.length} messages for user ${userId.slice(0, 8)}`);
      return messages;
    } catch (error) {
      console.error('[COACH] getConversationHistory error:', error);
      return [];
    }
  }

  /**
   * Get list of conversations for a user (summary view)
   * @param {string} userId - User ID
   * @param {number} limit - Max conversations to retrieve
   * @returns {Promise<Array>} Array of conversation summaries
   */
  async getConversations(userId, limit = 20) {
    try {
      if (!userId) return [];

      // Get distinct conversations with first message as title
      const conversations = await db
        .selectDistinctOn([coach_conversations.conversation_id], {
          conversation_id: coach_conversations.conversation_id,
          first_message: coach_conversations.content,
          created_at: coach_conversations.created_at,
          snapshot_id: coach_conversations.snapshot_id,
          topic_tags: coach_conversations.topic_tags,
        })
        .from(coach_conversations)
        .where(and(
          eq(coach_conversations.user_id, userId),
          eq(coach_conversations.role, 'user')
        ))
        .orderBy(coach_conversations.conversation_id, desc(coach_conversations.created_at))
        .limit(limit);

      console.log(`[COACH] getConversations: Found ${conversations.length} conversations for user ${userId.slice(0, 8)}`);
      return conversations;
    } catch (error) {
      console.error('[COACH] getConversations error:', error);
      return [];
    }
  }

  /**
   * Star/unstar a message for easy reference
   * @param {string} messageId - Message ID
   * @param {boolean} starred - Whether to star or unstar
   */
  async toggleMessageStar(messageId, userId, starred) {
    // 2026-09-10 (security finding [10], verified): the update was keyed by message id only
    // (any driver could star/unstar anyone's message) and returned nothing, so the route's
    // "found" branch was dead. Scope to the owner and return the row; DB errors propagate.
    if (typeof messageId !== 'string' || !messageId || typeof userId !== 'string' || !userId) return null;
    const [row] = await db
      .update(coach_conversations)
      .set({ is_starred: starred, updated_at: new Date() })
      .where(and(eq(coach_conversations.id, messageId), eq(coach_conversations.user_id, userId)))
      .returning({ id: coach_conversations.id, is_starred: coach_conversations.is_starred });
    if (row) console.log(`[COACH] Message ${messageId.slice(0, 8)} ${starred ? 'starred' : 'unstarred'}`);
    return row ?? null;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SYSTEM NOTES - AI observations about system enhancements
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Save a system enhancement note (AI observation)
   * @param {Object} noteData - System note data
   * @returns {Promise<Object|null>} Saved note or null
   */
  async saveSystemNote(noteData) {
    try {
      const {
        note_type,
        category,
        priority = 50,
        title,
        description,
        user_quote,
        triggering_user_id,
        triggering_conversation_id,
        triggering_snapshot_id,
        market_slug,
        is_market_specific = false
      } = noteData;

      if (!note_type || !category || !title || !description) {
        console.warn('[COACH] saveSystemNote: missing required fields');
        return null;
      }

      // Check if similar note exists (dedupe by title + category)
      const [existing] = await db
        .select()
        .from(coach_system_notes)
        .where(and(
          eq(coach_system_notes.title, title),
          eq(coach_system_notes.category, category)
        ))
        .limit(1);

      if (existing) {
        // Update occurrence count instead of creating duplicate
        await db
          .update(coach_system_notes)
          .set({
            occurrence_count: sql`${coach_system_notes.occurrence_count} + 1`,
            affected_users: sql`${coach_system_notes.affected_users} || ${JSON.stringify([triggering_user_id])}::jsonb`,
            updated_at: new Date()
          })
          .where(eq(coach_system_notes.id, existing.id));
        console.log(`[COACH] Updated existing system note: ${existing.id} (occurrence: ${existing.occurrence_count + 1})`);
        return existing;
      }

      const [note] = await db
        .insert(coach_system_notes)
        .values({
          note_type,
          category,
          priority,
          title,
          description,
          user_quote,
          triggering_user_id,
          triggering_conversation_id,
          triggering_snapshot_id,
          market_slug,
          is_market_specific,
          affected_users: triggering_user_id ? [triggering_user_id] : [],
        })
        .returning();

      console.log(`[COACH] Saved system note: ${note.id} (${note_type}/${category})`);
      return note;
    } catch (error) {
      console.error('[COACH] saveSystemNote error:', error);
      return null;
    }
  }

  /**
   * Save a Coach memo (Coach → Claude Code bridge).
   *
   * 2026-05-12: Coach memos route through coach_memos DB table for Cloud Run survivability.
   * Replaces the prior fs.appendFile-only path in chat.js that died on container redeploys.
   * Workspace operator pulls fresh rows into docs/coach-inbox.md via `npm run pull-coach-memos`.
   *
   * Dev-workspace auto-export: when not in a Replit deployment (i.e., running in the dev
   * workspace), the row is created with status='exported' and exported_at=NOW() so the
   * synchronous fs.appendFile that chat.js also performs is not double-appended later by
   * the pull script. See plan §8 (Risk: Dev double-write).
   *
   * Throws on validation/db failure (no silent null return) — callers in chat.js push the
   * error to results.errors so the SSE done frame surfaces it.
   *
   * @param {Object} memo - Validated COACH_MEMO payload + provenance.
   * @returns {Promise<Object>} The inserted coach_memos row.
   */
  async saveCoachMemo(memo) {
    const {
      type,
      title,
      detail,
      priority = 'medium',
      related_files = null,
      triggering_user_id = null,
      triggering_conversation_id = null,
      triggering_snapshot_id = null
    } = memo;

    if (!type || !title || !detail) {
      throw new Error(`saveCoachMemo: missing required field (type=${!!type}, title=${!!title}, detail=${!!detail})`);
    }

    const isDeployment = process.env.REPLIT_DEPLOYMENT === '1';
    const initialStatus = isDeployment ? 'new' : 'exported';
    const initialExportedAt = isDeployment ? null : new Date();

    const [row] = await db
      .insert(coach_memos)
      .values({
        type,
        title,
        detail,
        priority,
        related_files,
        status: initialStatus,
        source: 'coach',
        exported_at: initialExportedAt,
        triggering_user_id,
        triggering_conversation_id,
        triggering_snapshot_id,
      })
      .returning();

    if (!row) {
      throw new Error('saveCoachMemo: INSERT returned no row');
    }

    console.log(`[COACH] Saved coach memo: ${row.id} (${type}/${priority}) status=${row.status}`);
    return row;
  }

  /**
   * Get system notes triggered by a user's own chats.
   * 2026-08-11: user-scoped — rows carry user_quote (verbatim chat text), so
   * the previous global read let any authenticated user see every user's
   * quoted messages. An admin surface, if wanted later, is a separate
   * explicitly-gated route, not a default.
   * @param {string} userId - Requesting user (required)
   * @param {string} status - Filter by status (optional)
   * @param {number} limit - Max notes to retrieve
   * @returns {Promise<Array>} Array of system notes
   */
  async getSystemNotes(userId, status = null, limit = 50) {
    if (!userId) {
      console.warn('[COACH] getSystemNotes: no userId — returning empty (notes quote user chats)');
      return [];
    }
    try {
      const conditions = [eq(coach_system_notes.triggering_user_id, userId)];
      if (status) {
        conditions.push(eq(coach_system_notes.status, status));
      }

      const notes = await db
        .select()
        .from(coach_system_notes)
        .where(and(...conditions))
        .orderBy(desc(coach_system_notes.priority), desc(coach_system_notes.created_at))
        .limit(limit);

      return notes;
    } catch (error) {
      console.error('[COACH] getSystemNotes error:', error);
      return [];
    }
  }

  // 2026-05-26: Per-user context readers for Coach self-memory

  async getCoachMemosForContext(userId, limit = 25) {
    try {
      return await db
        .select({
          id: coach_memos.id,
          type: coach_memos.type,
          title: coach_memos.title,
          detail: coach_memos.detail,
          priority: coach_memos.priority,
          status: coach_memos.status,
          created_at: coach_memos.created_at,
        })
        .from(coach_memos)
        .where(eq(coach_memos.triggering_user_id, userId))
        .orderBy(desc(coach_memos.created_at))
        .limit(limit);
    } catch (error) {
      console.error('[COACH] getCoachMemosForContext error:', error);
      return [];
    }
  }

  async getCoachSystemNotesForContext(userId, limit = 25) {
    try {
      return await db
        .select({
          id: coach_system_notes.id,
          note_type: coach_system_notes.note_type,
          category: coach_system_notes.category,
          title: coach_system_notes.title,
          description: coach_system_notes.description,
          priority: coach_system_notes.priority,
          status: coach_system_notes.status,
          created_at: coach_system_notes.created_at,
        })
        .from(coach_system_notes)
        .where(eq(coach_system_notes.triggering_user_id, userId))
        .orderBy(desc(coach_system_notes.priority), desc(coach_system_notes.created_at))
        .limit(limit);
    } catch (error) {
      console.error('[COACH] getCoachSystemNotesForContext error:', error);
      return [];
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // NEWS/EVENT DEACTIVATION - User-specific content filtering
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Generate hash for news item deduplication
   * @private
   */
  _generateNewsHash(title, source, date) {
    const normalized = `${title || ''}_${source || ''}_${date || ''}`.toLowerCase().trim();
    return crypto.createHash('md5').update(normalized).digest('hex');
  }

  /**
   * Deactivate a news item for a user
   * @param {Object} deactivationData - Deactivation data
   * @returns {Promise<Object|null>} Deactivation record or null
   *
   * @example
   * // User asks to hide old news
   * await rideshareCoachDAL.deactivateNews({
   *   user_id: userId,
   *   news_title: 'Rideshare driver carjacked in East Dallas',
   *   reason: 'Article is from a year ago'
   * });
   *
   * @example
   * // User preference
   * await rideshareCoachDAL.deactivateNews({
   *   user_id: userId,
   *   news_title: 'Uber announces new driver incentives',
   *   reason: 'I only drive Lyft'
   * });
   */
  async deactivateNews(deactivationData) {
    try {
      const {
        user_id,
        news_title,
        news_source,
        news_date,
        reason, // Free-form - we'll learn patterns as users interact
        deactivated_by = 'user',
        snapshot_id // Optional: for real-time UI update
      } = deactivationData;

      if (!user_id || !news_title || !reason) {
        console.warn('[COACH] deactivateNews: missing required fields');
        return null;
      }

      const news_hash = this._generateNewsHash(news_title, news_source, news_date);

      const [deactivation] = await db
        .insert(news_deactivations)
        .values({
          user_id,
          news_hash,
          news_title,
          news_source,
          reason,
          deactivated_by,
        })
        .onConflictDoUpdate({
          target: [news_deactivations.user_id, news_deactivations.news_hash],
          set: {
            reason,
            created_at: new Date()
          }
        })
        .returning();

      console.log(`[COACH] Deactivated news: "${news_title.substring(0, 30)}..." for user ${user_id.slice(0, 8)} (reason: ${reason})`);

      // 2026-02-04: Real-time update - notify client to refresh briefing
      if (snapshot_id && deactivation) {
        const payload = JSON.stringify({ snapshot_id, type: 'news_update' });
        await db.execute(sql`SELECT pg_notify('briefing_ready', ${payload})`);
        console.log(`[RIDESHARE COACH] [DB] [LISTEN/NOTIFY] [briefing_ready] Sent notification for news update (snapshot: ${snapshot_id.slice(0, 8)})`);
      }

      return deactivation;
    } catch (error) {
      console.error('[COACH] deactivateNews error:', error);
      return null;
    }
  }

  /**
   * Get deactivated news hashes for a user (for filtering)
   * @param {string} userId - User ID
   * @returns {Promise<Set<string>>} Set of deactivated news hashes
   */
  async getDeactivatedNewsHashes(userId) {
    try {
      if (!userId) return new Set();

      const deactivations = await db
        .select({ news_hash: news_deactivations.news_hash })
        .from(news_deactivations)
        .where(eq(news_deactivations.user_id, userId));

      return new Set(deactivations.map(d => d.news_hash));
    } catch (error) {
      console.error('[COACH] getDeactivatedNewsHashes error:', error);
      return new Set();
    }
  }

  /**
   * Deactivate a discovered event
   * Supports lookup by either event_id or event_title (title-based lookup searches recent active events)
   * @param {Object} deactivationData - Deactivation data
   * @param {string} [deactivationData.event_id] - Direct event ID (optional if event_title provided)
   * @param {string} [deactivationData.event_title] - Event title for fuzzy lookup (optional if event_id provided)
   * @param {string} deactivationData.reason - Reason for deactivation
   * @param {string} [deactivationData.notes] - Additional notes
   * @param {string} [deactivationData.deactivated_by] - Who deactivated (default: 'ai_coach')
   * @param {string} [deactivationData.snapshot_id] - Snapshot ID for real-time update
   * @returns {Promise<Object|null>} Updated event or null
   */
  async deactivateEvent(deactivationData) {
    try {
      const {
        event_id,
        event_title,
        reason,
        notes,
        deactivated_by = 'ai_coach',
        snapshot_id, // Optional: for real-time UI update
        restrict_city = null // 2026-09-10: when set, only events in this city may match (driver-initiated)
      } = deactivationData;

      if (!reason) {
        console.warn('[COACH] deactivateEvent: missing reason');
        return null;
      }

      let targetEventId = event_id;

      // If no event_id, look up by title
      if (!targetEventId && event_title) {
        // Search for matching active event (case-insensitive, recent first)
        const normalizedTitle = event_title.trim().toLowerCase();

        const matchingEvents = await db
          .select({ id: discovered_events.id, title: discovered_events.title })
          .from(discovered_events)
          .where(and(
            eq(discovered_events.is_active, true),
            restrict_city ? ilike(discovered_events.city, restrict_city) : undefined
          ))
          .orderBy(desc(discovered_events.discovered_at))
          .limit(100); // Check recent events

        // Find best match (exact or close)
        const exactMatch = matchingEvents.find(e =>
          e.title?.toLowerCase() === normalizedTitle
        );

        if (exactMatch) {
          targetEventId = exactMatch.id;
          console.log(`[COACH] Found event by title: "${event_title}" -> ID ${targetEventId}`);
        } else {
          // Try partial match (title contains the search term or vice versa)
          const partialMatch = matchingEvents.find(e =>
            e.title?.toLowerCase().includes(normalizedTitle) ||
            normalizedTitle.includes(e.title?.toLowerCase())
          );

          if (partialMatch) {
            targetEventId = partialMatch.id;
            console.log(`[COACH] Found event by partial match: "${event_title}" -> "${partialMatch.title}" (ID ${targetEventId})`);
          }
        }
      }

      if (!targetEventId) {
        console.warn(`[COACH] deactivateEvent: could not find event - id: ${event_id}, title: "${event_title}"`);
        return null;
      }

      const deactivationReason = notes ? `${reason}: ${notes}` : reason;

      const [event] = await db
        .update(discovered_events)
        .set({
          is_active: false,
          deactivation_reason: deactivationReason,
          deactivated_at: new Date(),
          deactivated_by,
          updated_at: new Date()
        })
        .where(eq(discovered_events.id, targetEventId))
        .returning();

      console.log(`[COACH] Deactivated event: ${targetEventId} (reason: ${deactivationReason})`);

      // 2026-02-04: Real-time update - notify client to refresh briefing
      if (snapshot_id && event) {
        const payload = JSON.stringify({ snapshot_id, type: 'event_update' });
        await db.execute(sql`SELECT pg_notify('briefing_ready', ${payload})`);
        console.log(`[RIDESHARE COACH] [DB] [LISTEN/NOTIFY] [briefing_ready] Sent notification for event deactivation (snapshot: ${snapshot_id.slice(0, 8)})`);
      }

      return event;
    } catch (error) {
      console.error('[COACH] deactivateEvent error:', error);
      return null;
    }
  }

  /**
   * Reactivate a previously deactivated event (undo mistaken deactivation)
   * Supports lookup by either event_id or event_title
   * @param {Object} reactivationData - Reactivation data
   * @param {string} [reactivationData.event_id] - Direct event ID (optional if event_title provided)
   * @param {string} [reactivationData.event_title] - Event title for fuzzy lookup (optional if event_id provided)
   * @param {string} reactivationData.reason - Reason for reactivation
   * @param {string} [reactivationData.notes] - Additional notes
   * @param {string} [reactivationData.reactivated_by] - Who reactivated (default: 'ai_coach')
   * @param {string} [reactivationData.snapshot_id] - Snapshot ID for real-time update
   * @returns {Promise<Object|null>} Updated event or null
   */
  async reactivateEvent(reactivationData) {
    try {
      const {
        event_id,
        event_title,
        reason,
        notes,
        reactivated_by = 'ai_coach',
        snapshot_id // Optional: for real-time UI update
      } = reactivationData;

      if (!reason) {
        console.warn('[COACH] reactivateEvent: missing reason');
        return null;
      }

      let targetEventId = event_id;

      // If no event_id, look up by title (including inactive events)
      if (!targetEventId && event_title) {
        const normalizedTitle = event_title.trim().toLowerCase();

        // Search ALL events (including inactive ones) to find the deactivated event
        const matchingEvents = await db
          .select({ id: discovered_events.id, title: discovered_events.title, is_active: discovered_events.is_active })
          .from(discovered_events)
          .orderBy(desc(discovered_events.discovered_at))
          .limit(200); // Check more events since we need inactive ones too

        // Prioritize inactive events (the ones we want to reactivate)
        const inactiveEvents = matchingEvents.filter(e => !e.is_active);

        // Find best match among inactive events first
        const exactMatch = inactiveEvents.find(e =>
          e.title?.toLowerCase() === normalizedTitle
        );

        if (exactMatch) {
          targetEventId = exactMatch.id;
          console.log(`[COACH] Found inactive event by title: "${event_title}" -> ID ${targetEventId}`);
        } else {
          // Try partial match on inactive events
          const partialMatch = inactiveEvents.find(e =>
            e.title?.toLowerCase().includes(normalizedTitle) ||
            normalizedTitle.includes(e.title?.toLowerCase())
          );

          if (partialMatch) {
            targetEventId = partialMatch.id;
            console.log(`[COACH] Found inactive event by partial match: "${event_title}" -> "${partialMatch.title}" (ID ${targetEventId})`);
          }
        }
      }

      if (!targetEventId) {
        console.warn(`[COACH] reactivateEvent: could not find event - id: ${event_id}, title: "${event_title}"`);
        return null;
      }

      const reactivationNote = notes ? `Reactivated: ${reason} - ${notes}` : `Reactivated: ${reason}`;

      const [event] = await db
        .update(discovered_events)
        .set({
          is_active: true,
          deactivation_reason: null, // Clear the deactivation reason
          deactivated_at: null,
          deactivated_by: null,
          // Store reactivation info in a way that doesn't overwrite important fields
          updated_at: new Date()
        })
        .where(eq(discovered_events.id, targetEventId))
        .returning();

      console.log(`[COACH] Reactivated event: ${targetEventId} (reason: ${reactivationNote}, by: ${reactivated_by})`);

      // 2026-02-04: Real-time update - notify client to refresh briefing
      if (snapshot_id && event) {
        const payload = JSON.stringify({ snapshot_id, type: 'event_update' });
        await db.execute(sql`SELECT pg_notify('briefing_ready', ${payload})`);
        console.log(`[RIDESHARE COACH] [DB] [LISTEN/NOTIFY] [briefing_ready] Sent notification for event reactivation (snapshot: ${snapshot_id.slice(0, 8)})`);
      }

      return event;
    } catch (error) {
      console.error('[COACH] reactivateEvent error:', error);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ADD EVENT - Coach creates new events from driver-reported intel
  // 2026-02-17: Added per user request for full event management capability
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Add a new event to discovered_events from driver-reported intel
   * @param {Object} eventData - Event data from coach action tag
   * @returns {Promise<Object|null>} Created event or null
   */
  async addEvent(eventData) {
    try {
      if (!eventData?.city || !eventData?.state || !eventData?.timezone) return null;
      const { place_id: _unverifiedPlaceId, ...normalized } = normalizeEvent(eventData);
      const validation = validateEvent(normalized, { timezone: eventData.timezone });
      // Drivers may report a future schedule. Preserve it as unverified input;
      // date-window exclusion is not permission to invent or repair bad clocks.
      if (!validation.valid && !['starts_in_future', 'ended_before_today'].includes(validation.reason)) return null;
      normalized.expected_attendance = ['low', 'medium', 'high'].includes(eventData.expected_attendance) ? eventData.expected_attendance : null;
      const baseHash = generateEventHash(normalized);
      return await withEventVenueLock(null, async tx => {
        // Coach input has no provider-confirmed venue link. Do not attach a model
        // place ID or merge a claimed venue name into a known catalog identity.
        const eventHash = await resolveEventWriteHash(tx, { ...normalized, venue_id: null }, baseHash);
        const [event] = await tx.insert(discovered_events).values({ ...normalized,
          venue_id: null, event_hash: eventHash, is_active: true, is_verified: false,
          schema_version: validation.valid ? VALIDATION_SCHEMA_VERSION : 0,
        }).onConflictDoUpdate({ target: discovered_events.event_hash, set: {
          title: normalized.title, category: normalized.category,
          expected_attendance: normalized.expected_attendance, updated_at: new Date(),
        } }).returning();
        return event;
      });
    } catch (error) {
      console.error('[COACH] addEvent error:', error);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // UPDATE EVENT - Coach corrects event details from driver feedback
  // 2026-02-17: Added per user request for full event management capability
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Update an existing event's details (time, venue, category, etc.)
   * @param {Object} updateData - Update data from coach action tag
   * @returns {Promise<Object|null>} Updated event or null
   */
  async updateEvent(updateData) {
    try {
      const {
        event_title, event_id, event_start_time, event_end_time,
        event_start_date, venue_name, address, category,
        expected_attendance, notes, snapshot_id
      } = updateData;

      if (!event_title && !event_id) {
        console.warn('[COACH] updateEvent: need event_title or event_id');
        return null;
      }

      // Find the event
      let event;
      if (event_id) {
        [event] = await db.select().from(discovered_events)
          .where(eq(discovered_events.id, event_id)).limit(1);
      }
      if (!event && event_title) {
        // Fuzzy title search: case-insensitive LIKE
        [event] = await db.select().from(discovered_events)
          .where(
            and(
              sql`lower(${discovered_events.title}) LIKE lower(${'%' + event_title + '%'})`,
              eq(discovered_events.is_active, true)
            )
          )
          .orderBy(desc(discovered_events.discovered_at))
          .limit(1);
      }

      if (!event) {
        console.warn(`[COACH] updateEvent: could not find event - id: ${event_id}, title: "${event_title}"`);
        return null;
      }

      // Build update set (only include fields that were provided)
      const updates = { updated_at: new Date() };
      if (event_start_time !== undefined) updates.event_start_time = event_start_time;
      if (event_end_time !== undefined) updates.event_end_time = event_end_time;
      if (event_start_date !== undefined) updates.event_start_date = event_start_date;
      if (venue_name !== undefined) updates.venue_name = venue_name;
      if (address !== undefined) updates.address = address;
      if (category !== undefined) updates.category = category;
      if (expected_attendance !== undefined) updates.expected_attendance = expected_attendance;

      const [updated] = await db
        .update(discovered_events)
        .set(updates)
        .where(eq(discovered_events.id, event.id))
        .returning();

      console.log(`[COACH] updateEvent: "${event.title}" updated (${Object.keys(updates).filter(k => k !== 'updated_at').join(', ')})`);

      // Send real-time notification if snapshot_id available
      if (snapshot_id) {
        const payload = JSON.stringify({ snapshot_id, reason: 'event_updated', event_title: event.title });
        await db.execute(sql`SELECT pg_notify('briefing_ready', ${payload})`);
      }

      return updated;
    } catch (error) {
      console.error('[COACH] updateEvent error:', error);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MARKET INTELLIGENCE - Coach-contributed market insights
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Save market intelligence (from coach analysis)
   * @param {Object} intelData - Market intelligence data
   * @returns {Promise<Object|null>} Saved intel or null
   */
  async saveMarketIntelligence(intelData) {
    try {
      const {
        market,
        platform = 'both',
        intel_type,
        intel_subtype,
        title,
        summary,
        content,
        neighborhoods,
        boundaries,
        time_context,
        tags = [],
        priority = 50,
        source = 'ai_coach',
        confidence = 70,
        created_by = 'ai_coach'
      } = intelData;

      if (!market || !intel_type || !title || !content) {
        console.warn('[COACH] saveMarketIntelligence: missing required fields');
        return null;
      }

      const market_slug = market.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

      const [intel] = await db
        .insert(market_intelligence)
        .values({
          market,
          market_slug,
          platform,
          intel_type,
          intel_subtype,
          title,
          summary,
          content,
          neighborhoods,
          boundaries,
          time_context,
          tags,
          priority,
          source,
          confidence,
          created_by,
          coach_can_cite: true,
          coach_priority: priority,
        })
        .returning();

      console.log(`[COACH] Saved market intel: ${intel.id} (${market}/${intel_type})`);
      return intel;
    } catch (error) {
      console.error('[COACH] saveMarketIntelligence error:', error);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // VENUE CATALOG - Driver-contributed venue intel
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Save or update venue catalog entry (driver intel contribution)
   * @param {Object} venueData - Venue data
   * @returns {Promise<Object|null>} Saved venue or null
   */
  async saveVenueCatalogEntry(venueData) {
    try {
      const {
        place_id,
        venue_name,
        address,
        lat,
        lng,
        category,
        dayparts,
        staging_notes,
        city,
        metro,
        district,
        ai_estimated_hours,
        discovery_source = 'ai_coach'
      } = venueData;

      if (!venue_name || !address || !category) {
        console.warn('[COACH] saveVenueCatalogEntry: missing required fields');
        return null;
      }

      const district_slug = district
        ? district.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')
        : null;

      // Check if venue exists by place_id
      if (place_id) {
        const [existing] = await db
          .select()
          .from(venue_catalog)
          .where(eq(venue_catalog.place_id, place_id))
          .limit(1);

        if (existing) {
          // Update existing venue
          const [updated] = await db
            .update(venue_catalog)
            .set({
              staging_notes: staging_notes || existing.staging_notes,
              ai_estimated_hours: ai_estimated_hours || existing.ai_estimated_hours,
              validated_at: new Date(),
            })
            .where(eq(venue_catalog.venue_id, existing.venue_id))
            .returning();

          console.log(`[COACH] Updated venue: ${updated.venue_id} (${venue_name})`);
          return updated;
        }
      }

      // Create new venue entry
      // 2026-04-23: FIX — onConflictDoNothing protects against concurrent coach saves racing
      // on place_id (unique). If the pre-check at line ~2206 misses (race window between
      // SELECT and INSERT), the conflict returns no row; we then re-fetch the winning row
      // and return it. Without this guard, the loser raised 23505 all the way to the caller.
      const [venue] = await db
        .insert(venue_catalog)
        .values({
          place_id,
          venue_name,
          address,
          lat,
          lng,
          category,
          dayparts,
          staging_notes,
          city,
          metro,
          district,
          district_slug,
          ai_estimated_hours,
          discovery_source,
        })
        .onConflictDoNothing()
        .returning();

      if (venue) {
        console.log(`[COACH] Created venue: ${venue.venue_id} (${venue_name})`);
        return venue;
      }

      // Conflict (race with another concurrent save) — fetch the winner and return it.
      if (place_id) {
        const [existing] = await db
          .select()
          .from(venue_catalog)
          .where(eq(venue_catalog.place_id, place_id))
          .limit(1);
        if (existing) {
          console.log(`[COACH] Venue already created concurrently: ${existing.venue_id} (${venue_name})`);
          return existing;
        }
      }
      console.warn(`[COACH] Venue insert returned no row and no place_id to recover (${venue_name})`);
      return null;
    } catch (error) {
      console.error('[COACH] saveVenueCatalogEntry error:', error);
      return null;
    }
  }

  /**
   * Add staging notes to an existing venue
   * @param {string} placeId - Google Place ID
   * @param {Object} stagingNotes - Staging notes to add
   * @returns {Promise<Object|null>} Updated venue or null
   */
  async addVenueStagingNotes(placeId, stagingNotes) {
    try {
      if (!placeId || !stagingNotes) {
        console.warn('[COACH] addVenueStagingNotes: missing required fields');
        return null;
      }

      const [venue] = await db
        .update(venue_catalog)
        .set({
          staging_notes: sql`COALESCE(${venue_catalog.staging_notes}, '{}')::jsonb || ${JSON.stringify(stagingNotes)}::jsonb`,
          validated_at: new Date(),
        })
        .where(eq(venue_catalog.place_id, placeId))
        .returning();

      if (venue) {
        console.log(`[COACH] Added staging notes to venue: ${placeId}`);
      }
      return venue;
    } catch (error) {
      console.error('[COACH] addVenueStagingNotes error:', error);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // TIPS EXTRACTION - Learn from successful conversations
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Extract and save tips from a coach response
   * @param {string} userId - User ID
   * @param {string} responseContent - Coach response containing tips
   * @param {Object} context - Context (city, state, etc.)
   * @returns {Promise<number>} Number of tips extracted
   */
  async extractAndSaveTips(userId, responseContent, context = {}) {
    let savedCount = 0;
    try {
      // Look for actionable patterns in the response
      const tipPatterns = [
        /(?:try|consider|i recommend|you should|tip:)\s+([^.!?]+[.!?])/gi,
        /(?:what works|pro tip|insider tip):\s+([^.!?]+[.!?])/gi,
        /(?:turn on|enable|activate|use)\s+(?:your\s+)?(\w+\s+(?:filter|mode|setting)[^.!?]*[.!?])/gi,
      ];

      const extractedTips = [];
      for (const pattern of tipPatterns) {
        let match;
        while ((match = pattern.exec(responseContent)) !== null) {
          extractedTips.push(match[1].trim());
        }
      }

      // Save each unique tip as a user intel note
      const uniqueTips = [...new Set(extractedTips)].slice(0, 5); // Max 5 tips per response

      for (const tip of uniqueTips) {
        if (context.signal?.aborted) break;
        const saved = await this.saveUserNote({
          user_id: userId,
          note_type: 'tip',
          category: 'strategy',
          title: tip.substring(0, 50),
          content: tip,
          market_slug: context.market_slug,
          importance: 60,
          created_by: 'ai_coach'
        });
        if (saved) savedCount++;
      }

      if (savedCount > 0) {
        console.log(`[COACH] Extracted ${savedCount} tips from coach response`);
      }
      return savedCount;
    } catch (error) {
      console.error('[COACH] extractAndSaveTips error:', error);
      return savedCount;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ZONE INTELLIGENCE - Crowd-sourced market knowledge
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Generate market slug from city/state
   * @param {string} city - City name
   * @param {string} state - State abbreviation
   * @returns {string} Market slug (e.g., "dallas-tx")
   */
  generateMarketSlug(city, state) {
    if (!city || !state) return null;
    const normalizedCity = city.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    const normalizedState = state.toLowerCase().replace(/[^a-z0-9]+/g, '');
    return `${normalizedCity}-${normalizedState}`;
  }

  /**
   * Save zone intelligence from AI Coach conversation
   * Implements cross-driver learning: if zone already exists, increment reports and confidence
   *
   * @param {Object} zoneData - Zone intelligence data
   * @returns {Promise<Object|null>} Saved/updated zone or null
   *
   * @example
   * await rideshareCoachDAL.saveZoneIntelligence({
   *   market_slug: 'dallas-tx',
   *   zone_type: 'dead_zone',
   *   zone_name: 'The area around Galleria after 11pm',
   *   reason: 'Driver said they waited 45 min with no pings',
   *   time_constraints: { after_hour: 23 },
   *   user_id: userId,
   *   conversation_id: conversationId
   * });
   */
  async saveZoneIntelligence(zoneData) {
    try {
      const {
        market_slug,
        zone_type,
        zone_name,
        zone_description,
        lat,
        lng,
        radius_miles,
        address_hint,
        time_constraints,
        reason,
        user_id,
        conversation_id
      } = zoneData;

      if (!market_slug || !zone_type || !zone_name) {
        console.warn('[COACH] saveZoneIntelligence: missing required fields');
        return null;
      }

      // Check if similar zone already exists in this market
      // Match by zone_type and similar name (fuzzy match)
      const normalizedName = zone_name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const existing = await db
        .select()
        .from(zone_intelligence)
        .where(and(
          eq(zone_intelligence.market_slug, market_slug),
          eq(zone_intelligence.zone_type, zone_type),
          eq(zone_intelligence.is_active, true)
        ))
        .limit(100);

      // Find matching zone by name similarity
      const matchingZone = existing.find(z => {
        const existingName = z.zone_name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        // Simple containment check - could be improved with fuzzy matching
        return existingName.includes(normalizedName) || normalizedName.includes(existingName);
      });

      if (matchingZone) {
        // Cross-driver learning: update existing zone
        const contributors = matchingZone.contributing_users || [];
        const conversations = matchingZone.source_conversations || [];

        // Only add user if not already a contributor
        if (user_id && !contributors.includes(user_id)) {
          contributors.push(user_id);
        }
        if (conversation_id && !conversations.includes(conversation_id)) {
          conversations.push(conversation_id);
        }

        // Increase confidence with more reports (max 95)
        const newConfidence = Math.min(95, matchingZone.confidence_score + 10);

        const [updated] = await db
          .update(zone_intelligence)
          .set({
            reports_count: matchingZone.reports_count + 1,
            confidence_score: newConfidence,
            contributing_users: contributors,
            source_conversations: conversations,
            last_reason: reason || matchingZone.last_reason,
            last_reported_by: user_id,
            last_reported_at: new Date(),
            updated_at: new Date(),
            // Update coordinates if we now have them
            lat: lat ?? matchingZone.lat,
            lng: lng ?? matchingZone.lng,
            address_hint: address_hint || matchingZone.address_hint,
          })
          .where(eq(zone_intelligence.id, matchingZone.id))
          .returning();

        console.log(`[COACH] Zone intel updated: "${zone_name}" now has ${updated.reports_count} reports, confidence=${updated.confidence_score}`);
        return updated;
      } else {
        // New zone - create it
        const [created] = await db
          .insert(zone_intelligence)
          .values({
            market_slug,
            zone_type,
            zone_name,
            zone_description: zone_description || reason,
            lat: lat ?? null,
            lng: lng ?? null,
            radius_miles: radius_miles || 0.5,
            address_hint: address_hint || null,
            time_constraints: time_constraints || {},
            is_time_specific: !!(time_constraints && Object.keys(time_constraints).length > 0),
            reports_count: 1,
            confidence_score: 50,
            contributing_users: user_id ? [user_id] : [],
            source_conversations: conversation_id ? [conversation_id] : [],
            last_reason: reason,
            last_reported_by: user_id,
            last_reported_at: new Date(),
          })
          .returning();

        console.log(`[COACH] New zone intel created: "${zone_name}" in ${market_slug} (${zone_type})`);
        return created;
      }
    } catch (error) {
      console.error('[COACH] saveZoneIntelligence error:', error);
      return null;
    }
  }

  /**
   * Get zone intelligence for a market
   * @param {string} marketSlug - Market slug (e.g., "dallas-tx")
   * @param {Object} options - Filter options
   * @returns {Promise<Array>} Zone intelligence items
   */
  async getZoneIntelligence(marketSlug, options = {}) {
    try {
      const { zone_type, min_confidence = 30, limit = 50 } = options;

      const conditions = [
        eq(zone_intelligence.market_slug, marketSlug),
        eq(zone_intelligence.is_active, true),
        gte(zone_intelligence.confidence_score, min_confidence)
      ];

      if (zone_type) {
        conditions.push(eq(zone_intelligence.zone_type, zone_type));
      }

      const zones = await db
        .select()
        .from(zone_intelligence)
        .where(and(...conditions))
        .orderBy(desc(zone_intelligence.confidence_score), desc(zone_intelligence.reports_count))
        .limit(limit);

      console.log(`[COACH] getZoneIntelligence: Found ${zones.length} zones in ${marketSlug}`);
      return zones;
    } catch (error) {
      console.error('[COACH] getZoneIntelligence error:', error);
      return [];
    }
  }

  /**
   * Get zone intelligence summary for AI prompt
   * @param {string} marketSlug - Market slug
   * @returns {Promise<string>} Formatted zone intel for AI
   */
  async getZoneIntelligenceSummary(marketSlug) {
    try {
      if (!marketSlug) return '';

      const zones = await this.getZoneIntelligence(marketSlug, { min_confidence: 40, limit: 20 });
      if (zones.length === 0) return '';

      let summary = `\n\n**Local Zone Intelligence for ${marketSlug}** (crowd-sourced from drivers):\n`;

      const byType = {};
      for (const zone of zones) {
        if (!byType[zone.zone_type]) byType[zone.zone_type] = [];
        byType[zone.zone_type].push(zone);
      }

      const typeLabels = {
        dead_zone: 'Dead Zones',
        danger_zone: 'Danger Zones',
        honey_hole: '🍯 Honey Holes',
        surge_trap: '🪤 Surge Traps',
        staging_spot: '🅿️ Staging Spots',
        event_zone: '🎉 Event Zones'
      };

      for (const [type, typeZones] of Object.entries(byType)) {
        summary += `\n${typeLabels[type] || type}:\n`;
        for (const z of typeZones.slice(0, 5)) {
          const confidence = z.reports_count > 1 ? `(${z.reports_count} reports)` : '(new)';
          const time = z.is_time_specific ? `[time-specific]` : '';
          summary += `  • ${z.zone_name} ${confidence} ${time}\n`;
        }
      }

      return summary;
    } catch (error) {
      console.error('[COACH] getZoneIntelligenceSummary error:', error);
      return '';
    }
  }
}

// Export singleton instance
export const rideshareCoachDAL = new RideshareCoachDAL();
