// The provider owns the query and SSE subscription; this page forwards its
// typed section envelopes unchanged, including pending/failure metadata.
import React, { memo } from 'react';
import BriefingTab from '@/components/BriefingTab';
import { useCoPilot } from '@/contexts/co-pilot-context';
import { useLocation } from '@/contexts/location-context-clean';

function BriefingPage() {
  const { contextSnapshotId, timezone, briefingData } = useCoPilot();
  const location = useLocation();
  const { isLoading } = briefingData;

  return (
    <div className="max-w-7xl mx-auto px-4 pt-6 pb-6 mb-24" data-testid="briefing-page">
      {(briefingData.generationError || briefingData.isRetryExhausted) && (
        <p role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {briefingData.generationError
            ? 'Some Briefing sections are incomplete. Available results are shown in each tab.'
            : 'Briefing updates are unavailable. The tabs show the last confirmed results.'}
        </p>
      )}
      <BriefingTab
        updatesStopped={!!briefingData.generationError || briefingData.isRetryExhausted}
        snapshotId={contextSnapshotId || undefined}
        locationStatus={location.locationError?.message || (location.isLoading ? 'Getting your location for Briefing…' : undefined)}
        timezone={timezone}
        weatherData={briefingData.weatherData}
        trafficData={briefingData.trafficData}
        newsData={briefingData.newsData}
        eventsData={briefingData.eventsData}
        schoolClosuresData={briefingData.schoolClosuresData}
        airportData={briefingData.airportData}
        isEventsLoading={isLoading.events}
        isTrafficLoading={isLoading.traffic}
        isNewsLoading={isLoading.news}
        isAirportLoading={isLoading.airport}
        isSchoolClosuresLoading={isLoading.schoolClosures}
      />
    </div>
  );
}

export default memo(BriefingPage);
