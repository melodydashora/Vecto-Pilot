import { useState, memo } from "react";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Newspaper, Loader, MapPin, ChevronUp, ChevronDown } from "lucide-react";
import { filterTodayEvents } from '@/utils/co-pilot-helpers';
import EventsComponent from "./EventsComponent";
import { WeatherCard } from "./briefing/WeatherCard";
import { TrafficCard } from "./briefing/TrafficCard";
import { NewsCard } from "./briefing/NewsCard";
import { AirportCard } from "./briefing/AirportCard";
import { SchoolClosuresCard } from "./briefing/SchoolClosuresCard";

interface BriefingEvent {
  title?: string;
  venue?: string;
  location?: string;
  address?: string;
  city?: string;
  event_start_date?: string;
  event_end_date?: string;
  event_start_time?: string;
  event_end_time?: string;
  event_type?: string;
  subtype?: string;
  latitude?: number;
  longitude?: number;
  impact?: 'high' | 'medium' | 'low' | null;
  [key: string]: unknown;
}

interface BriefingTabProps {
  snapshotId?: string;
  updatesStopped?: boolean;
  locationStatus?: string;
  timezone?: string | null;
  weatherData?: any;
  trafficData?: any;
  newsData?: any;
  eventsData?: {
    events?: BriefingEvent[];
    marketEvents?: BriefingEvent[];
    // 2026-09-13: null-tolerant — the provider now forwards the hook's envelope unchanged.
    market_name?: string | null;
    market_status?: 'complete' | 'partial' | 'unavailable';
    unresolved_market_events?: number;
    reason?: string | null;
    // 2026-07-06 (todo #24): pending/failed/verified-empty are three states
    _pending?: boolean;
    _generationFailed?: boolean;
  };
  isEventsLoading?: boolean;
  isTrafficLoading?: boolean;
  isNewsLoading?: boolean;
  isAirportLoading?: boolean;
  isSchoolClosuresLoading?: boolean;
  schoolClosuresData?: any;
  airportData?: any;
}

const BriefingTab = memo(function BriefingTab({
  snapshotId,
  updatesStopped,
  locationStatus,
  weatherData,
  trafficData,
  newsData,
  eventsData,
  isEventsLoading,
  isTrafficLoading,
  isNewsLoading,
  isAirportLoading,
  isSchoolClosuresLoading,
  schoolClosuresData,
  airportData,
  timezone
}: BriefingTabProps) {
  const [expandedMarketEvents, setExpandedMarketEvents] = useState(false);
  const [section, setSection] = useState('Weather');

  // Process Events Data
  const allEvents = (eventsData?.events || []).map((event: BriefingEvent) => ({
    ...event,
    title: event.title || 'Untitled Event',
    subtype: event.event_type || event.subtype,
    venue: event.venue || event.location,
  }));

  // Process Market Events
  const marketName = eventsData?.market_name || null;
  const allMarketEvents = (eventsData?.marketEvents || []).map((event: BriefingEvent) => ({
    ...event,
    title: event.title || 'Untitled Event',
    subtype: event.event_type || event.subtype,
    venue: event.venue || event.location,
  }));
  const marketEventsToday = filterTodayEvents(allMarketEvents, timezone ?? undefined);
  const sections = {
    Weather: weatherData, Traffic: trafficData, Airport: airportData,
    News: newsData, Events: eventsData, 'School Closures': schoolClosuresData,
  };
  const selected = sections[section as keyof typeof sections];
  const incomplete = updatesStopped && (!selected || selected._pending);

  return (
    <div className="space-y-6" data-testid="briefing-container">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 flex-wrap">
          <Newspaper className="w-5 h-5 text-indigo-600" />
          <h1 className="text-xl font-semibold text-gray-800 dark:text-gray-100">Driver Briefing</h1>
        </div>
      </div>

      <Tabs value={section} onValueChange={setSection} className="space-y-4">
        <TabsList aria-label="Briefing sections" className="grid h-auto w-full grid-cols-3 gap-1 sm:grid-cols-6">
          {Object.keys(sections).map(label => (
            <TabsTrigger key={label} value={label} className="min-h-11 min-w-0 whitespace-normal px-1 leading-tight">{label}</TabsTrigger>
          ))}
        </TabsList>
        {!snapshotId ? (
          <TabsContent value={section} data-testid="briefing-no-snapshot">
            <Card><CardContent className="p-6"><p role="status">{locationStatus || 'Use Refresh to get a local Briefing.'}</p></CardContent></Card>
          </TabsContent>
        ) : incomplete && !(section === 'Events' && (allEvents.length || marketEventsToday.length)) ? (
          <TabsContent value={section}>
            <p role="status" className="rounded-lg border p-4">{section} results could not be confirmed for this Briefing.</p>
          </TabsContent>
        ) : <>
          <TabsContent value="Weather"><WeatherCard weatherData={weatherData} timezone={timezone ?? undefined} /></TabsContent>
          <TabsContent value="Traffic"><TrafficCard trafficData={trafficData} isTrafficLoading={!!isTrafficLoading} /></TabsContent>
          <TabsContent value="Airport"><AirportCard airportData={airportData} isAirportLoading={!!isAirportLoading} /></TabsContent>
          <TabsContent value="News"><NewsCard newsData={newsData} isNewsLoading={!!isNewsLoading} /></TabsContent>
          <TabsContent value="Events" className="space-y-4">

      {/* Events Sections */}
      {incomplete && <p role="status">Event collection is incomplete. Available events are shown below.</p>}
      {!incomplete && (isEventsLoading || eventsData?._pending) && !eventsData?._generationFailed && (
        <Card className="bg-gradient-to-r text-slate-900 from-indigo-50 to-purple-50 border-indigo-200">
          <CardContent className="p-6">
            <div className="flex items-center justify-center py-8">
              <Loader className="w-5 h-5 animate-spin text-indigo-600 mr-2" />
              <span role="status" className="text-gray-600">{allEvents.length ? 'Still collecting events. Verified events appear below.' : 'Loading events...'}</span>
            </div>
          </CardContent>
        </Card>
      )}
      {eventsData?._generationFailed && (
        // Failed ≠ empty: show the recorded reason, never "no events" (todo #24)
        <Card className="bg-gradient-to-r text-slate-900 from-indigo-50 to-purple-50 border-indigo-200">
          <CardContent className="p-6">
            <div role="alert" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
              Events are incomplete{eventsData?.reason ? ` — ${eventsData.reason}` : ''}.
              {allEvents.length > 0 && ' Verified events collected so far are shown below.'}
            </div>
          </CardContent>
        </Card>
      )}
      {!isEventsLoading && !eventsData?._pending && !eventsData?._generationFailed && allEvents.length === 0 && eventsData?.reason && (
        // 2026-04-19: H4 fix — when events generation completed but returned
        // nothing (e.g., "No events found for this location"), surface the
        // server-provided reason instead of an empty silent card. Was previously
        // a blank EventsComponent render — users had no signal whether events
        // were still loading, broken, or genuinely empty.
        <Card className="bg-gradient-to-r text-slate-900 from-indigo-50 to-purple-50 border-indigo-200">
          <CardContent className="p-6">
            <div className="text-sm text-gray-600">{eventsData.reason}</div>
          </CardContent>
        </Card>
      )}
      {allEvents.length > 0 && (
        <EventsComponent events={allEvents} isLoading={false} timezone={timezone ?? undefined} />
      )}

      {eventsData?.market_status === 'unavailable' && (
        <p role="status" className="text-sm text-amber-800 dark:text-amber-300">Additional market events are temporarily unavailable.</p>
      )}
      {eventsData?.market_status === 'partial' && (
        <p role="status" className="text-sm text-amber-800 dark:text-amber-300">Some market events have unconfirmed times and are not shown.</p>
      )}
      {marketEventsToday.length > 0 && (
        <Card className="bg-gradient-to-r text-slate-900 from-amber-50 to-orange-50 border-amber-200">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              <button type="button" aria-expanded={expandedMarketEvents}
                onClick={() => setExpandedMarketEvents(value => !value)}
                className="flex min-h-11 w-full flex-wrap items-center gap-2 text-left">
                <MapPin className="w-5 h-5 text-amber-600" />
                <span>Major Events in Your Market</span>
                {marketName && (
                  <Badge variant="outline" className="bg-amber-100 text-amber-700 border-amber-300 ml-1">
                    {marketName}
                  </Badge>
                )}
                <Badge variant="outline" className="bg-red-100 text-red-700 border-red-300">
                  {marketEventsToday.length} major events
                </Badge>
              {expandedMarketEvents ? (
                <ChevronUp className="w-5 h-5 text-amber-600" />
              ) : (
                <ChevronDown className="w-5 h-5 text-amber-600" />
              )}
              </button>
            </CardTitle>
          </CardHeader>
          {expandedMarketEvents && (
            <CardContent className="pt-0">
              <EventsComponent events={marketEventsToday} isLoading={false} timezone={timezone ?? undefined} />
            </CardContent>
          )}
        </Card>
      )}

          </TabsContent>
          <TabsContent value="School Closures">
            <SchoolClosuresCard schoolClosuresData={schoolClosuresData} isSchoolClosuresLoading={!!isSchoolClosuresLoading} timezone={timezone} />
          </TabsContent>
        </>}
      </Tabs>
    </div>
  );
});

export default BriefingTab;
