import { useState } from "react";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MapPin, Clock, AlertCircle, TrendingUp, ChevronDown, ChevronUp, Navigation, Calendar } from "lucide-react";
import { eventDisplayFields, filterValidEvents, formatEventRunDisplay, formatEventTime, formatEventTimeRange } from "@/utils/co-pilot-helpers";

// 2026-01-10: Use symmetric field names (event_start_date, event_start_time)
interface EventVariant {
  id?: string;
  title: string;
  venue?: string;
  event_start_date?: string;
  event_end_date?: string;  // For multi-day events (e.g., Dec 1 - Jan 4)
  event_start_time?: string;
  event_end_time?: string;
}

interface Event extends EventVariant {
  address?: string;
  event_variants?: EventVariant[];
  event_end_conflict?: boolean;
  type?: string;
  subtype?: string;
  estimated_distance_miles?: number;
  straight_line_distance_miles?: number | null;
  impact?: "high" | "medium" | "low" | null;
  recommended_driver_action?: string;
  confidence?: string;
  latitude?: number;
  longitude?: number;
  location?: string;
  [key: string]: unknown;
}

interface EventsComponentProps {
  events: Event[];
  isLoading?: boolean;
  timezone?: string;
}

function endUncertaintyMessage(reports: EventVariant[] = []): string {
  const knownEnds = reports.map(report => report.event_end_time?.trim()).filter((end): end is string => !!end);
  if (knownEnds.length === reports.length) return 'Reported end times disagree. End time is unconfirmed.';
  // Compare displayed clock values so equivalent 24h/12h reports are not described
  // as disagreement merely because another source omitted its end.
  const distinctEnds = new Set(knownEnds.map(end =>
    formatEventTime(end).replace(/\s/g, '').toUpperCase().replace(/^0(?=\d)/, '')));
  return distinctEnds.size > 1
    ? 'Reported end times disagree, and some reports omit an end time. End time is unconfirmed.'
    : 'Some reports omit an end time. End time is unconfirmed.';
}

export default function EventsComponent({ events: savedEvents, isLoading: _isLoading, timezone }: EventsComponentProps) {
  const events = (Array.isArray(savedEvents) ? savedEvents : []).map(event => ({
    ...event, ...eventDisplayFields(event, timezone),
    event_variants: event.event_variants?.map(variant => ({ ...variant, ...eventDisplayFields(variant, timezone) })),
  }));
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({
    today: true,
    upcoming: true,
    concerts: true,
    sports: true,
    festivals: true,
    conventions: true,
    other: true,
  });

  // 2026-09-11: The server reconciles identity. Classify each supplied group using its
  // original reports, retaining one card if any report passes the existing date/time filter.
  // A disputed end time stays unresolved on the displayed group.
  const { todayEvents, upcomingEvents, invalidEvents } = (Array.isArray(events) ? events : []).reduce((result, event) => {
    const reports = event.event_variants?.length ? event.event_variants : [event];
    const filtered = filterValidEvents(reports, timezone);
    if (filtered.todayEvents.length) result.todayEvents.push(event);
    else if (filtered.upcomingEvents.length) result.upcomingEvents.push(event);
    else result.invalidEvents.push(event);
    return result;
  }, { todayEvents: [] as Event[], upcomingEvents: [] as Event[], invalidEvents: [] as Event[] });
  const validEvents = [...todayEvents, ...upcomingEvents];

  // Log filtering results for debugging
  if (invalidEvents.length > 0) {
    console.log(`[EventsComponent] Filtered out ${invalidEvents.length} events without valid times`);
  }

  // Open navigation to event location
  const openNavigation = (event: Event) => {
    // Try coordinates first, fall back to address
    if (Number.isFinite(event.latitude) && Number.isFinite(event.longitude)) {
      // Use Google Maps with coordinates
      const url = `https://www.google.com/maps/dir/?api=1&destination=${event.latitude},${event.longitude}`;
      window.open(url, '_blank');
    } else if (event.address) {
      // Use address for navigation
      const encodedAddress = encodeURIComponent(event.address);
      const url = `https://www.google.com/maps/dir/?api=1&destination=${encodedAddress}`;
      window.open(url, '_blank');
    } else if (event.venue) {
      // Try venue name as last resort
      const encodedVenue = encodeURIComponent(event.venue);
      const url = `https://www.google.com/maps/search/?api=1&query=${encodedVenue}`;
      window.open(url, '_blank');
    }
  };

  const hasNavigationInfo = (event: Event) => {
    return (Number.isFinite(event.latitude) && Number.isFinite(event.longitude)) || !!event.address || !!event.venue;
  };

  const getImpactColor = (impact?: string) => {
    switch (impact) {
      case "high":
        return "bg-red-100 text-red-700 border-red-300";
      case "medium":
        return "bg-yellow-100 text-yellow-700 border-yellow-300";
      default:
        return "bg-green-100 text-green-700 border-green-300";
    }
  };

  const _getCategoryIcon = (subtype?: string) => {
    if (!subtype) return "📌";
    const sub = subtype.toLowerCase();
    if (sub.includes("concert") || sub.includes("music")) return "🎵";
    if (sub.includes("sport") || sub.includes("game")) return "🏀";
    if (sub.includes("festival") || sub.includes("fair")) return "🎉";
    if (sub.includes("convention") || sub.includes("expo")) return "🎪";
    if (sub.includes("theater") || sub.includes("show")) return "🎭";
    return "📍";
  };

  const getCategoryName = (subtype?: string): string => {
    if (!subtype) return "other";
    const sub = subtype.toLowerCase();
    if (sub.includes("concert") || sub.includes("music")) return "concerts";
    if (sub.includes("sport") || sub.includes("game")) return "sports";
    if (sub.includes("festival") || sub.includes("fair")) return "festivals";
    if (sub.includes("convention") || sub.includes("expo")) return "conventions";
    if (sub.includes("theater") || sub.includes("show")) return "other";
    return "other";
  };

  // Group events by category (using only valid events)
  const groupedEvents = validEvents.reduce((acc, event) => {
    const category = getCategoryName(event.subtype);
    if (!acc[category]) acc[category] = [];
    acc[category].push(event);
    return acc;
  }, {} as Record<string, Event[]>);

  const toggleCategory = (category: string) => {
    setExpandedCategories((prev) => ({
      ...prev,
      [category]: !prev[category],
    }));
  };

  const categoryDisplayNames: Record<string, string> = {
    concerts: "🎵 Concerts & Live Music",
    sports: "🏀 Sports & Games",
    festivals: "🎉 Festivals & Events",
    conventions: "🎪 Conventions & Expos",
    other: "📍 Events",
  };

  const categoryColors: Record<string, string> = {
    concerts: "from-pink-50 to-rose-50 border-pink-200",
    sports: "from-blue-50 to-cyan-50 border-blue-200",
    festivals: "from-purple-50 to-indigo-50 border-purple-200",
    conventions: "from-yellow-50 to-amber-50 border-yellow-200",
    other: "from-gray-50 to-slate-50 border-gray-200",
  };

  if (!events || events.length === 0 || validEvents.length === 0) {
    // 2026-03-28: Differentiate between "no events at all" and "events found but invalid times"
    const noEventsAtAll = !events || events.length === 0;
    return (
      <Card className="bg-gradient-to-r text-slate-900 from-gray-50 to-slate-50 border-gray-200">
        <CardContent className="p-6">
          <div className="flex items-center justify-center py-8 text-slate-600">
            <AlertCircle className="w-5 h-5 mr-2" />
            <span>
              {noEventsAtAll
                ? "No events found in your area"
                : "No events found with valid times"}
            </span>
          </div>
          {!noEventsAtAll && invalidEvents.length > 0 && (
            <p className="text-xs text-center text-slate-600 mt-2">
              ({invalidEvents.length} event{invalidEvents.length !== 1 ? 's' : ''} found but missing start/end times)
            </p>
          )}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4" data-testid="events-component">
      {Object.entries(groupedEvents)
        .sort(([a], [b]) => {
          const order = { concerts: 0, sports: 1, festivals: 2, conventions: 3, other: 4 };
          return (order[a as keyof typeof order] ?? 999) - (order[b as keyof typeof order] ?? 999);
        })
        .map(([category, categoryEvents]) => (
          <Card
            key={category}
            className={`bg-gradient-to-r text-slate-900 ${categoryColors[category]}`}
            data-testid={`events-category-${category}`}
          >
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                <button type="button" aria-expanded={!!expandedCategories[category]}
                  onClick={() => toggleCategory(category)}
                  className="flex min-h-11 w-full items-center gap-2 rounded text-left focus-visible:outline">
                  {categoryDisplayNames[category]}
                  <Badge variant="outline" className="mr-auto bg-white/70 text-gray-700 border-gray-300">
                    {categoryEvents.length}
                  </Badge>
                  {expandedCategories[category] ? (
                    <ChevronUp className="w-5 h-5 text-gray-600" />
                  ) : (
                    <ChevronDown className="w-5 h-5 text-gray-600" />
                  )}
                </button>
              </CardTitle>
            </CardHeader>

            {expandedCategories[category] && (
              <CardContent>
                <div className="space-y-3">
                  {categoryEvents.map((event, idx) => (
                    <div
                      key={idx}
                      className="p-3 bg-white/60 rounded-lg border border-gray-200 hover:border-gray-400 transition-colors"
                      data-testid={`event-${category}-${idx}`}
                    >
                      <div className="flex items-start justify-between gap-2 mb-2">
                        <div className="flex-1">
                          <h4 className="font-semibold text-gray-900 text-sm leading-tight">{event.title}</h4>
                          {event.venue && (
                            <p className="text-xs text-gray-600 mt-0.5">@ {event.venue}</p>
                          )}
                        </div>
                        {event.impact && (
                          <Badge variant="outline" className={`text-xs ${getImpactColor(event.impact)}`}>
                            {event.impact}
                          </Badge>
                        )}
                      </div>

                      <div className="space-y-1.5 text-xs text-gray-600">
                        {/* Date and Time - Always show for valid events */}
                        {/* 2026-01-10: Use symmetric field names (event_start_date, event_start_time) */}
                        <div className="flex flex-wrap items-center gap-2">
                          {event.event_start_date && (() => {
                            // 2026-06-11: For an active multi-day run, show "Today … · runs
                            // through <end>" instead of the run START date (which can be weeks
                            // ago and read as stale). Single-day events are unchanged.
                            const run = formatEventRunDisplay(event.event_start_date, event.event_end_date, timezone);
                            return (
                              <div className="flex items-center gap-1">
                                <Calendar className="w-3 h-3 text-indigo-500 flex-shrink-0" />
                                <span className={`font-medium ${run.isToday ? 'text-green-600' : 'text-indigo-600'}`}>
                                  {run.dateLabel}
                                </span>
                                {run.runThrough && (
                                  <span className="text-slate-600">· runs through {run.runThrough}</span>
                                )}
                              </div>
                            );
                          })()}
                          {event.event_start_time && (
                            <div className="flex items-center gap-1">
                              <Clock className="w-3 h-3 text-gray-500 flex-shrink-0" />
                              <span>
                                {event.event_end_conflict
                                  ? `Starts ${formatEventTime(event.event_start_time)}`
                                  : formatEventTimeRange(event.event_start_time, event.event_end_time)}
                              </span>
                            </div>
                          )}
                        </div>

                        {event.event_end_conflict && (
                          <p className="flex items-start gap-1 font-medium text-amber-800">
                            <AlertCircle className="w-3 h-3 mt-0.5 flex-shrink-0" aria-hidden="true" />
                            {endUncertaintyMessage(event.event_variants)}
                          </p>
                        )}

                        {event.event_variants && event.event_variants.length > 1 && (
                          <details className="rounded border border-gray-200 p-2">
                            <summary className="cursor-pointer font-medium text-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
                              Source reports ({event.event_variants.length})
                            </summary>
                            <ul className="mt-2 space-y-2">
                              {event.event_variants.map((report, reportIndex) => (
                                <li key={`${report.id || 'report'}-${reportIndex}`} className="break-words">
                                  <p className="font-medium text-gray-900">{report.title}</p>
                                  <p>
                                    Reported end: {report.event_end_time
                                      ? `${report.event_end_date ? `${report.event_end_date} at ` : ''}${formatEventTime(report.event_end_time)}`
                                      : 'Not reported'}
                                  </p>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}

                        {event.address && (
                          <div className="flex items-start gap-2">
                            <MapPin className="w-3 h-3 text-gray-500 mt-0.5 flex-shrink-0" />
                            <span>{event.address}</span>
                          </div>
                        )}

                        {Number.isFinite(event.straight_line_distance_miles) ? (
                          <div className="flex items-center gap-2">
                            <TrendingUp className="w-3 h-3 text-gray-500 flex-shrink-0" />
                            <span>{event.straight_line_distance_miles!.toFixed(1)} straight-line miles away</span>
                          </div>
                        ) : event.estimated_distance_miles != null && (
                          <div className="flex items-center gap-2">
                            <TrendingUp className="w-3 h-3 text-gray-500 flex-shrink-0" />
                            <span>{event.estimated_distance_miles} miles away</span>
                          </div>
                        )}
                      </div>

                      {/* Navigation button */}
                      {hasNavigationInfo(event) && (
                        <div className="mt-2 pt-2 border-t border-gray-200">
                          <Button
                            variant="outline"
                            size="sm"
                            className="w-full text-xs h-7 bg-blue-50 hover:bg-blue-100 text-blue-700 border-blue-200"
                            onClick={(e) => {
                              e.stopPropagation();
                              openNavigation(event);
                            }}
                          >
                            <Navigation className="w-3 h-3 mr-1.5" />
                            Navigate to Venue
                          </Button>
                        </div>
                      )}

                      {event.recommended_driver_action && (
                        <div className="mt-2 pt-2 border-t border-gray-200">
                          <p className="text-xs font-medium text-blue-700 bg-blue-50 px-2 py-1 rounded">
                            💡 {event.recommended_driver_action}
                          </p>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </CardContent>
            )}
          </Card>
        ))}
    </div>
  );
}
