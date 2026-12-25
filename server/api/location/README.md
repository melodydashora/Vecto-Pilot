> **Last Verified:** 2026-02-01

# Location API (`server/api/location/`)

## Purpose

GPS processing, geocoding, weather, air quality, and snapshot management.

## ⚠️ CRITICAL RULE: session_id

**DO NOT update `users.session_id` from this API!**

`session_id` is the auth session identifier managed by:
- Login endpoint (sets new UUID)
- Logout endpoint (sets null)
- Auth middleware TTL checks (sets null on expiry)

**Bug History (2026-01-07):** Location API was setting `session_id = req.query.session_id || null`, which overwrote the auth session with null immediately after login, causing instant logouts. See `LESSONS_LEARNED.md` → "Auth Loop on Login".

## Files

| File | Route | Purpose |
|------|-------|---------|
| `location.js` | `/api/location/*` | GPS, geocoding, weather, AQ (largest route file) |
| `snapshot.js` | `/api/snapshot/*` | Location snapshot CRUD |

## Endpoints

### Location Resolution
```
GET  /api/location/resolve        - Geocode coords to city/state/timezone
POST /api/location/reverse        - Reverse geocode address to coords
GET  /api/location/ip             - Retired (410 gps_required)
```

Live location requires a fresh device reading even in an embedded preview.
See the [driver session rules](../../../docs/architecture/DRIVER_SESSION_RULES.md)
for accuracy limits and the distinction between Coach and Strategy.

### Weather & Air Quality
```
GET  /api/location/weather        - Verified current weather (forecast belongs to Briefing)
GET  /api/location/airquality     - AQI data
GET  /api/location/pollen         - Pollen count and allergen data
```

### User Session (No Location Data)
```
GET  /api/users/me                - Current user's session info (device, snapshot ref)
```
Note: Users table has NO location fields (2026-01-05). Location data lives in snapshots table.

### Snapshots
```
POST  /api/location/snapshot              - Save new snapshot
GET   /api/location/snapshots/:snapshotId - Get snapshot by ID
GET   /api/snapshot/:id                   - Get snapshot by ID (alias)
GET   /api/snapshot/latest                - Get latest snapshot for user
PATCH /api/location/snapshot/:snapshotId/enrich - Fetch verified environment for saved coordinates; body values ignored
```

### Briefing Generation
```
POST /api/location/news-briefing  - Generate news briefing for location
```

## Data Flow (Updated Dec 2025)

```
GPS coords → /api/location/resolve
                    ↓
        ┌───────────────────────────────────┐
        │ 1. Look up users by req.auth.userId│
        │    ├─ EXISTS → UPDATE that row    │
        │    └─ MISSING → INSERT row keyed  │
        │       on the authenticated user_id │
        │                                   │
        │ 2. Check exact six-decimal key   │
        │    ├─ HIT → use cached address    │
        │    └─ MISS → call Google APIs     │
        │                                   │
        │ 3. Reuse current_snapshot_id      │
        │    if fresh + same exact coords,  │
        │    create new snapshot            │
        └───────────────────────────────────┘
                    ↓
        Return: city, state, formattedAddress, timeZone, user_id
```

**Snapshot Creation:**
1. The normal client flow calls `/api/location/resolve`; the server saves a pending snapshot.
2. Full V1 requests must have an exact server-resolved `coords_cache` row. Minimal requests resolve through Google. Browser labels and creation times do not establish location identity or freshness.
3. `/snapshot/:snapshotId/enrich` uses the owned snapshot's coordinates to fetch and atomically save weather/air, source receipts and readiness. Completed snapshots stay immutable. Missing required data blocks readiness.
4. Market identity is looked up from the current resolved location; home-profile market is not substituted.
5. Holiday and airport briefing sections are produced by the Briefing pipeline. Strategy waits for complete Snapshot and Briefing source records.

The current environment contract, cache limits, observation ages and legacy-row behavior are documented in [the September 12 decision](../../../docs/architecture/2026-09-12-SNAPSHOT-ENVIRONMENT.md).

September 10, 2026: airport context uses the pure `buildAirportContext` mapper
in `server/lib/location/airport-context.js`. FAA minutes and delay flags remain
nullable; unavailable/unsupported status does not mean zero delay or a closure.
Ground stops remain separate from whole-airport closure, and restrictions retain
their scope/reason. Feed and retrieval timestamps are copied only when supplied.

**Market Field (September 12, 2026):**
- The existing `market` column describes the current coordinate-resolved location.
- A missing market stays pending; the driver's home market does not fill it.
- Briefing uses the saved value for market-wide discovery.

## Caching (Four-Tier)

| Tier | Table/Source | Precision | Use Case |
|------|--------------|-----------|----------|
| 1 | `users` | ~100m (haversine) | Same device, hasn't moved much |
| 2 | `coords_cache` | ~11cm (6 decimal) | Different device, same location |
| 3 | `markets` | City/suburb | Known market → pre-stored timezone |
| 4 | Google API | Exact | Cache miss, new location |

**Market Timezone Fast-Path (New Jan 2026):**
- 102 global markets with pre-stored timezones
- 3,333 city aliases for suburb/neighborhood matching
- Skips Google Timezone API for known markets (~200-300ms savings)
- Progressive matching: city+state → city-only → alias

**Benefits:**
- Users table lookup = fastest (device-specific, no API call)
- Coords cache = fast (shared across devices)
- Market lookup = fast (timezone only, no Google API)
- Google API = slowest (only when needed)

## Snapshot Reuse Logic (Updated 2026-01-31)

Snapshots have a 60-minute TTL for reuse, BUT city changes force a fresh snapshot:

```
User Request → Check existing snapshot
                     ↓
            ┌───────────────────────────────────┐
            │ 1. City changed?                  │
            │    YES → Create new snapshot      │
            │                                   │
            │ 2. Age < 60 min?                  │
            │    YES → Reuse snapshot           │
            │    NO  → Create new snapshot      │
            │                                   │
            │ 3. force=true?                    │
            │    YES → Create new snapshot      │
            └───────────────────────────────────┘
```

**Why This Matters:**
- Driver in Frisco sees Frisco events/traffic
- Driver moves to Dallas (within 60 min)
- OLD: Reused snapshot → stale Frisco data
- NEW: City change detected → fresh Dallas data

**Implementation (location.js lines 937-964):**
```javascript
const cityChanged = existingSnapshot.city?.toLowerCase() !== city?.toLowerCase() ||
                    existingSnapshot.state?.toLowerCase() !== state?.toLowerCase();

if (cityChanged) {
  // Create fresh snapshot for new city
}
```

## Connections

- **Uses:** `../../db/drizzle.js` for database access
- **Uses:** `../../../shared/schema.js` for database schema
- **Uses:** `../../lib/location/geo.js` for distance calculations
- **Uses:** `../../lib/location/geocode.js` for forward geocoding
- **Uses:** Google Maps API (Geocoding, Weather, Air Quality)
- **Called by:** Client LocationContext on GPS update

## Import Paths

```javascript
// Database
import { db } from '../../db/drizzle.js';
import { snapshots, users, coords_cache, markets } from '../../../shared/schema.js';

// Location lib
import { haversineDistanceMeters } from '../../lib/location/geo.js';  // For 100m threshold check
import { geocodeAddress, getTimezoneForCoords } from '../../lib/location/geocode.js';
import { getSnapshotContext } from '../../lib/location/get-snapshot-context.js';
// Note: reverseGeocode is in server/lib/venue/venue-address-resolver.js (venue-specific)

// Validation
import { snapshotMinimalSchema } from '../../validation/schemas.js';
import { validateBody } from '../../middleware/validate.js';

// Utils
import { validateIncomingSnapshot } from '../../util/validate-snapshot.js';
import { uuidOrNull } from '../../util/uuid.js';
```

## Logging Conventions (matrixLog Tier 3 — 2026-05-02)

This module uses the `matrixLog` 8-field structured logger (`server/logger/matrix.js`).

### Categories used

- `category: 'LOCATION'` — GPS / geocode / weather / AQ / timezone resolution
- `category: 'SNAPSHOT'` — snapshot creation / enrichment (from `snapshot.js` and the `/api/location/snapshot` endpoint)
- `connection`: `'API'` for Google Maps Geocode/Timezone/Weather/Pollen calls; `'DB'` for `coords_cache` / `snapshots` / `users` writes; `'CACHE'` when serving from `coords_cache`
- `action`: `RESOLVE`, `GEOCODE`, `TIMEZONE_LOOKUP`, `WEATHER_FETCH`, `AIRQUALITY_FETCH`, `CACHE_HIT`, `CACHE_MISS`, `CITY_CHANGE`, `SNAPSHOT_CREATE`, etc.
- `tableName`: `COORDS_CACHE`, `SNAPSHOTS`, `USERS` (when `connection='DB'`)
- `location`: `location.js:<functionName>` (e.g., `location.js:resolveLocation`)

### Redaction policy

Per Tier 3 plan §3 and matrixLog spec at `server/logger/matrix.js:26-39`:

- **Coordinates (lat/lng)** — never appear in messages, even truncated. Dropped entirely. (URL construction for outbound API requests is unaffected; this only constrains log message text.)
- **Full address (`formattedAddress`)** — never in messages. Field-presence boolean may be logged.
- **City / state** — never in messages; available via JSON sidecar with `withContext({ snapshot_id })`.

### Correlation in JSON sidecar

`request_id` and `snapshot_id` ride along in JSON output for log-pipeline correlation. Full coordinate values may appear in JSON sidecar (the spec only forbids them in pretty/console messages); evaluate per-deployment whether log pipelines should also redact.
