import React, { useState, useEffect, useCallback, useContext } from "react";
import {
  MapPin,
  RefreshCw,
  Car,
  CloudRain,
  Cloud,
  Sun,
  CloudSnow,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/useToast";
import { LocationContext } from "@/contexts/location-context-clean";
import { useQuery } from "@tanstack/react-query";
import { QUERY_KEYS } from '@/constants/apiRoutes';
// 2026-04-05: Hamburger menu for secondary pages (Sign Out, Settings, About, etc.)
import HamburgerMenu from '@/components/HamburgerMenu';

// Daypart classification — shared/dayparts.js adapter (via @shared re-export).
// Requires the GPS-resolved timezone; there is no device-timezone fallback.
import { classifyDayPart } from "@/lib/daypart";

// Extended type to support legacy location context shapes (backwards compatibility)
type ExtendedLocationContext = {
  currentCoords?: { latitude: number; longitude: number } | null;
  currentLocationString?: string;
  city?: string | null;
  state?: string | null;
  timeZone?: string | null;
  isUpdating?: boolean;
  lastUpdated?: string | null;
  refreshGPS?: () => Promise<string | null>;
  overrideCoords?: { latitude: number; longitude: number; city?: string } | null;
  weather?: { temp: number; conditions: string; description?: string } | null;
  airQuality?: { aqi: number; category: string } | null;
  isLocationResolved?: boolean;
  lastSnapshotId?: string | null;
  runId?: string | null;
  collectionId?: string | null;
  gpsDetected?: boolean;
  checkingSession?: boolean;
  isLoading?: boolean;
  setOverrideCoords?: (coords: { latitude: number; longitude: number; city?: string } | null) => void;
  // Legacy nested location shape
  location?: {
    currentCoords?: { latitude: number; longitude: number } | null;
    currentLocation?: string;
    currentLocationString?: string;
    city?: string | null;
    state?: string | null;
    timeZone?: string | null;
    isUpdating?: boolean;
    lastUpdated?: string | null;
    refreshGPS?: () => Promise<string | null>;
  };
  // Direct coordinate properties (another legacy shape)
  latitude?: number;
  longitude?: number;
  // FAIL HARD signal from location enrichment
  locationError?: { code: string; message: string } | null;
};

/**
 * GlobalHeader - Real-time driver location and context display
 * - Reads saved location, time, weather and air quality from LocationContext
 * - Explicit refresh prepares new context and then Strategy when preferences are ready
 * - Collection failures stay local so other pages remain available
 * Memoized to prevent unnecessary re-renders from parent context updates
 */

const GlobalHeaderComponent: React.FC<{ coach?: boolean }> = ({ coach = false }) => {
  // CRITICAL FIX Issue #3: Removed incorrect useLocation hook and used useContext for LocationContext
  const loc = useContext(LocationContext) as ExtendedLocationContext | null;
  const { toast } = useToast();

  // state for display
  const [now, setNow] = useState<Date>(new Date());
  const [timeString, setTimeString] = useState<string>("");
  const [dateString, setDateString] = useState<string>("");
  const [dayOfWeek, setDayOfWeek] = useState<string>("");
  const [timeContextLabel, setTimeContextLabel] = useState<string>("");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastRefreshTime, setLastRefreshTime] = useState<number>(0);
  // Weather and air quality from context (fetched once in LocationContext, no duplicate calls)
  const weather = loc?.weather ?? null;
  const airQuality = loc?.airQuality ?? null;

  // 2026-07-06: Holiday moved off the snapshot into the BRIEFING row
  // (briefings.holiday section, detected by pipelines/holiday.js with the
  // complete snapshot). Query key matches useBriefingQueries' aggregate so
  // React Query dedupes with the briefing tab; we select only the holiday
  // section. Refetches on briefing_ready SSE as sections land.
  const snapshotId = loc?.lastSnapshotId ?? null;
  // The CoPilotProvider owns this query's fetching, retries, and SSE subscription.
  // A second queryFn here used to replace its error/retry policy in the shared cache.
  const { data: holidaySection } = useQuery({
    queryKey: QUERY_KEYS.BRIEFING_AGGREGATE(snapshotId!),
    enabled: false,
    select: (data: any) => data?.briefing?.holiday ?? null,
  });

  // 'none' = VERIFIED not a holiday; errorMarker/_generationFailed = detection
  // failed (reason recorded in the briefing row) — either way, no amber banner.
  const isHoliday =
    holidaySection?.is_holiday === true &&
    !!holidaySection?.holiday &&
    holidaySection.holiday !== 'none' &&
    !holidaySection?._generationFailed;
  const holiday = isHoliday ? holidaySection.holiday : null;

  // 2026-07-06: Removed the /api/auth/me query. Its response is
  // { user, profile, vehicle } — the `ok`/`timezone`/`city`/`formatted_address`
  // keys this header used to read never existed, so that "database priority"
  // path was dead code. Worse, the only timezone in that response is the
  // driver's HOME timezone from registration — wrong whenever they work
  // another market. Time context comes from LocationContext only, which is
  // GPS coords → Google Timezone API. No other source is acceptable.

  // location from context, supporting both shapes
  // PRIORITY: Use override coords if available (manual city search), otherwise use GPS
  const overrideCoords = loc?.overrideCoords ?? null;
  const gpsCoords =
    loc?.currentCoords ??
    loc?.location?.currentCoords ??
    (loc?.latitude != null && loc?.longitude != null
      ? { latitude: loc.latitude, longitude: loc.longitude }
      : null);

  const coords = overrideCoords || gpsCoords;

  // Priority: override city (manual search), then GPS-resolved context city/state
  const currentLocationString =
    overrideCoords?.city ??
    (loc?.city && loc?.state ? `${loc.city}, ${loc.state}` : null) ??
    (loc?.location?.city && loc?.location?.state
      ? `${loc.location.city}, ${loc.location.state}`
      : null) ??
    loc?.currentLocationString ??
    loc?.location?.currentLocation ?? // Try currentLocation (the actual state key)
    loc?.location?.currentLocationString ??
    "";

  const isLocationResolved = loc?.isLocationResolved ?? Boolean(
    Number.isFinite(coords?.latitude) && Number.isFinite(coords?.longitude) &&
    currentLocationString && currentLocationString !== "Getting location..." &&
    currentLocationString !== "Detecting...",
  );
  const locationError = loc?.locationError ?? null;

  // CRITICAL FIX Issue #3: Get refreshGPS from the correctly imported context
  const refreshGPS: undefined | (() => Promise<string | null>) =
    loc?.refreshGPS ?? loc?.location?.refreshGPS;

  const isUpdating: boolean = Boolean(
    loc?.isUpdating ?? loc?.location?.isUpdating,
  );

  const lastUpdatedRaw = loc?.lastUpdated ?? loc?.location?.lastUpdated ?? null;
  const lastUpdated: Date | null = lastUpdatedRaw
    ? new Date(lastUpdatedRaw)
    : null;
  // Briefing failures do not revoke a verified GPS fix. A failed location
  // refresh or permission change retains the previous observation for context.
  const locationHeld = !!locationError && !locationError.code.startsWith('briefing_');
  const lastKnown = isLocationResolved && (locationHeld || (isUpdating && !!loc?.isLoading));
  const locationLabel = loc?.checkingSession ? 'Checking saved location…'
    : loc?.gpsDetected ? (isUpdating ? 'Location detected · checking local conditions…' : 'Location detected')
    : isUpdating || !locationError ? 'Finding your location…' : 'Location unavailable';

  // This display clock does not collect location or write snapshots.
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  // 2026-07-06: the old vecto-snapshot-saved holiday listener is gone —
  // holiday now arrives via the briefing aggregate query above (the event no
  // longer carries holiday fields, and for months it only ever carried
  // hardcoded null/false anyway).

  // Compute local time fields for display — GPS-resolved timezone ONLY.
  // The timezone is resolved server-side from GPS coords via the Google
  // Timezone API and arrives through LocationContext. Until it arrives we
  // show an explicit syncing state: rendering the device's timezone here
  // would fabricate time context for drivers working outside their home
  // market (2026-07-06 Indiana incident) — fallbacks are not allowed.
  useEffect(() => {
    const tz = loc?.timeZone || loc?.location?.timeZone || null;

    if (!tz) {
      setTimeString("--:--:--");
      setDateString("");
      setDayOfWeek("");
      setTimeContextLabel("syncing local time…");
      return;
    }

    const formatter = new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
      timeZone: tz,
    });
    const dayFmt = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      timeZone: tz,
    });

    // Format date with timezone awareness (e.g., "Dec 17")
    const dateFmt = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: tz,
    });

    setTimeString(formatter.format(now));
    setDateString(dateFmt.format(now));
    const day = dayFmt.format(now);
    const { label } = classifyDayPart(now, tz);

    // Just show day and context label separately (avoid duplicate)
    setDayOfWeek(day);
    setTimeContextLabel(label);
  }, [now, loc?.timeZone, loc?.location?.timeZone]);

  // ---- helpers -------------------------------------------------------------

  const timeAgo = (d: Date) => {
    const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
    if (diffMin < 1) return "just now";
    if (diffMin === 1) return "1m ago";
    if (diffMin < 60) return `${diffMin}m ago`;
    const h = Math.floor(diffMin / 60);
    return h === 1 ? "1h ago" : `${h}h ago`;
  };

  const formatLocation = () => {
    // Show the GPS-resolved city from LocationContext
    if (
      currentLocationString &&
      currentLocationString !== "Getting location..." &&
      currentLocationString !== "Detecting..."
    ) {
      return currentLocationString;
    }
    // Show "Resolving..." instead of raw coordinates (less scary for users)
    // Coordinates are available but city/state haven't resolved yet
    if (coords?.latitude != null && coords?.longitude != null) {
      return "Resolving location...";
    }
    return "Detecting...";
  };

  // The saved air reading uses the provider's universal index and category.
  // An EPA color scale would give a different meaning to the same number.
  const WeatherIcon = /rain/i.test(weather?.conditions ?? '') ? CloudRain
    : /cloud/i.test(weather?.conditions ?? '') ? Cloud
    : /snow/i.test(weather?.conditions ?? '') ? CloudSnow : Sun;
  // NOTE: Weather and air quality are fetched ONCE in location-context-clean.tsx
  // during enrichment and exposed via context. GlobalHeader reads from context only.
  // This prevents duplicate API calls and billing.

  const handleRefreshLocation = useCallback(async () => {
    if (!refreshGPS) return;

    // Throttle: ignore clicks within 10 seconds of last refresh
    const now = Date.now();
    if (now - lastRefreshTime < 10000) {
      const remaining = Math.ceil((10000 - (now - lastRefreshTime)) / 1000);
      toast({
        title: "Please wait",
        description: `You can refresh again in ${remaining} seconds.`,
      });
      return;
    }

    setIsRefreshing(true);
    setLastRefreshTime(now);

    try {
      const snapshotId = await refreshGPS();
      if (!snapshotId) {
        toast({ title: "Refresh unfinished", description: "Your current results are still available. Try again when ready.", variant: "destructive" });
        return;
      }
      toast({ title: "Location refreshed", description: "Strategy starts automatically once Briefing and preferences are ready." });
    } catch (_err) {
      toast({
        title: "Refresh unfinished",
        description: "Your current results are still available. Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsRefreshing(false);
    }
  }, [refreshGPS, toast, lastRefreshTime]);

  // DEV ONLY: Force fresh session for testing
  const handleForceFreshSession = useCallback(() => {
    console.log("🧹 [DEV] Forcing fresh session - clearing all localStorage");

    // Clear all localStorage
    localStorage.clear();

    toast({
      title: "Fresh session initiated",
      description: "All data cleared. Reloading...",
    });

    // Reload returns to sign-in/setup; it does not admit a fresh main run.
    setTimeout(() => {
      window.location.reload();
    }, 500);
  }, [toast]);

  const place = isLocationResolved ? formatLocation() : locationLabel;
  const blockedInFrame = locationError?.code === 'location_blocked_by_page' && window.self !== window.top;
  return (
    <header className="shrink-0 bg-gradient-to-r from-blue-800 to-indigo-800 text-white shadow-sm">
      <div className="mx-auto flex min-h-14 max-w-7xl items-center gap-2 px-3 sm:gap-4 sm:px-5">
        <div className="flex shrink-0 items-center gap-2">
          <span className="grid size-8 place-items-center rounded-xl bg-white/15" aria-hidden="true">
            <Car className="size-5" />
          </span>
          <span className="text-base font-bold tracking-tight sm:text-lg">Vecto Pilot™</span>
        </div>
        <div className="ml-auto flex min-w-0 items-center justify-end gap-2 text-sm sm:gap-4">
          {!coach && <>
            <span className="hidden truncate text-xs text-blue-100 sm:block">
              {dayOfWeek && `${dayOfWeek}, ${dateString} · `}{isHoliday ? holiday : timeContextLabel}
            </span>
            {weather && (
              <span className="flex items-center gap-1 font-medium" title={weather.description || weather.conditions}>
                <WeatherIcon className="size-4" aria-hidden="true" />
                <span className="sr-only">{weather.conditions} </span>{Math.round(weather.temp)}°
              </span>
            )}
            {airQuality && (
              <span className="hidden whitespace-nowrap text-xs sm:inline" title={airQuality.category}>
                AQI {airQuality.aqi}<span className="sr-only"> {airQuality.category}</span>
              </span>
            )}
            {dayOfWeek && <time className="whitespace-nowrap font-semibold tabular-nums" title={`${dayOfWeek}, ${dateString} · ${timeContextLabel}`}>
              {timeString.replace(/:\d\d (AM|PM)$/, ' $1')}
            </time>}
          </>}
          <HamburgerMenu />
        </div>
      </div>
      {/* Coach has an independent observation, clock and refresh. A MAIN
          refresh here would also replace the driver's Briefing. */}
      {!coach && <div className="border-t border-white/10 bg-black/10">
        <div className="mx-auto flex min-h-11 max-w-7xl items-center gap-2 px-3 text-sm sm:px-5">
          <MapPin className="size-4 shrink-0 text-blue-100" aria-hidden="true" />
          <span className="min-w-0 truncate font-medium" title={place}>
            {lastKnown && 'Last known location · '}{place}
          </span>
          {lastUpdated && Number.isFinite(lastUpdated.getTime())
            ? <time className="shrink-0 text-xs text-blue-100" dateTime={lastUpdated.toISOString()}>({timeAgo(lastUpdated)})</time>
            : lastKnown && <span className="shrink-0 text-xs text-blue-100">(time unknown)</span>}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {blockedInFrame ? <a className="inline-flex min-h-11 items-center px-2 underline" href={window.location.pathname}
              target="_blank" rel="noopener noreferrer">Open in tab</a> : (
              <Button variant="ghost" size="sm" onClick={handleRefreshLocation}
                disabled={isRefreshing || !refreshGPS || isUpdating || loc?.checkingSession}
                className="h-11 min-w-11 px-2 text-white hover:bg-white/15 hover:text-white"
                aria-label={locationHeld ? "Retry location" : "Refresh"}
                aria-busy={isRefreshing || isUpdating}
                title={isUpdating ? "Refreshing" : "Refresh location, Briefing and Strategy"}
                data-testid="button-refresh-location">
                <RefreshCw aria-hidden="true" className={`size-4 ${isRefreshing || isUpdating ? "motion-safe:animate-spin" : ""}`} />
                {locationHeld && <span className="ml-1">Retry</span>}
              </Button>
            )}
            {import.meta.env.DEV && <Button variant="ghost" size="sm" onClick={handleForceFreshSession}
              className="h-11 w-11 p-1 text-white hover:bg-red-500/30"
              aria-label="Force fresh session (clear all data)" title="DEV: Clear all localStorage and reload"
              data-testid="button-force-fresh-session">
              <Trash2 className="size-4" />
            </Button>}
          </div>
        </div>
        {locationHeld && locationError && <p role="alert" className="mx-auto max-w-7xl px-3 pb-2 text-sm sm:px-5">
          {locationError.message}
          {locationError.code === 'location_accuracy' && window.self !== window.top &&
            <> <a href={window.location.pathname} target="_blank" rel="noopener noreferrer" className="inline-block underline">Open in tab</a></>}
        </p>}
      </div>}
    </header>
  );
};
// Memoize to prevent unnecessary re-renders when parent context updates
export default React.memo(GlobalHeaderComponent);
