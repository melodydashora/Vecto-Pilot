import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/contexts/auth-context';
import { API_ROUTES } from '@/constants/apiRoutes';
import { Button } from '@/components/ui/button';
import { Info, MapPin, RefreshCw } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { useCoachSnapshot } from '@/hooks/coach/useCoachSnapshot';

interface SourceState { state: string; timezone?: string | null; updated_at?: string | null; observed_at?: string | null; generated_at?: string | null }
export interface CoachContextProgress {
  read_at: string | null;
  snapshot: SourceState;
  strategy: SourceState & { created_at: string | null };
  briefing: SourceState;
  event_updates?: SourceState;
  offers: SourceState & { count: number; limit: number };
}

const labels: Record<string, string> = {
  complete: 'Available', partial: 'Partial', pending: 'In progress', missing: 'Not available yet',
  failed: 'Generation failed', read_failed: 'Could not read saved data', available: 'Available', unavailable: 'Unavailable',
};
function at(value: string | null | undefined, sourceTimezone?: string | null) {
  if (!value || !Number.isFinite(new Date(value).getTime())) return 'time unavailable';
  let timezone = sourceTimezone || 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(); }
  catch { timezone = 'UTC'; }
  return `${new Date(value).toLocaleString(undefined, { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' })} ${timezone}`;
}

export function CoachContextReadout({ progress }: { progress: CoachContextProgress }) {
  const failed = [progress.snapshot, progress.strategy, progress.briefing, progress.offers, progress.event_updates].some(source => source && ['failed', 'read_failed'].includes(source.state));
  return <section className="text-sm" aria-label="Coach saved context">
    <h2 className="text-base font-semibold">Coach details</h2>
    <dl className="mt-3 grid gap-3">
      <div><dt className="inline font-medium">Location: </dt><dd className="inline">{labels[progress.snapshot.state] || 'Unverified'} · observed {at(progress.snapshot.observed_at, progress.snapshot.timezone)}</dd></div>
      <div><dt className="inline font-medium">Strategy: </dt><dd className="inline">{labels[progress.strategy.state] || 'Unverified'} · updated {at(progress.strategy.updated_at, progress.strategy.timezone)}</dd></div>
      <div><dt className="inline font-medium">Briefing: </dt><dd className="inline">{labels[progress.briefing.state] || 'Unverified'} · {progress.briefing.generated_at ? `generated ${at(progress.briefing.generated_at, progress.briefing.timezone)}` : `updated ${at(progress.briefing.updated_at, progress.briefing.timezone)}`}</dd></div>
      <div><dt className="inline font-medium">Recent offers: </dt><dd className="inline">{progress.offers.state === 'available' ? `${progress.offers.count} recent (up to ${progress.offers.limit})` : labels[progress.offers.state] || 'Unverified'} · updated {at(progress.offers.updated_at)}</dd></div>
      {progress.event_updates && <div><dt className="inline font-medium">Event follow-up </dt><dd className="inline">{labels[progress.event_updates.state] || 'Unavailable'} · updated {at(progress.event_updates.updated_at, progress.event_updates.timezone)}</dd></div>}
    </dl>
    {failed && <p role="alert" className="mt-2 text-red-700 dark:text-red-400">Some sources failed. Coach can use the rest.</p>}
    <p className="mt-2 text-xs text-muted-foreground">Saved sources checked {at(progress.read_at, progress.snapshot.timezone)}. Each question reads them again.</p>
  </section>;
}

export function CoachSnapshotStatus({ context }: { context: ReturnType<typeof useCoachSnapshot> }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 60_000);
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update); document.removeEventListener('visibilitychange', update); };
  }, []);
  const snapshot = context.snapshot;
  const minutes = snapshot ? Math.max(0, Math.floor((now - snapshot.gps_timestamp) / 60_000)) : 0;
  const age = minutes === 0 ? 'just now' : minutes === 1 ? '1 minute ago' : minutes < 60 ? `${minutes} minutes ago`
    : `${Math.floor(minutes / 60)} ${minutes < 120 ? 'hour' : 'hours'} ago`;
  const observed = snapshot ? new Date(snapshot.gps_timestamp).toLocaleString(undefined, {
    timeZone: snapshot.timeZone, dateStyle: 'short', timeStyle: 'short',
  }) : null;
  return <section aria-label="Coach location" className="flex min-w-0 flex-1 items-center justify-end gap-1">
    <div className="min-w-0 text-right text-xs text-slate-600 dark:text-slate-300">
      {snapshot && <p title={`${observed} · ${snapshot.timeZone}`} className="flex items-center justify-end gap-1 font-medium text-foreground">
        <MapPin aria-hidden className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
        <span className="truncate">{[snapshot.city, snapshot.state].filter(Boolean).join(', ') || 'Coach location'}</span>
      </p>}
      <p role="status">{context.refreshing || context.loading ? 'Locating…'
        : snapshot ? `${context.error ? 'Last observed' : 'observed'} ${age}` : !context.error ? 'No location yet' : null}</p>
      {context.error && <p role="alert" className="text-amber-800 dark:text-amber-300">
        {context.error}
      </p>}
    </div>
    <Button type="button" variant="ghost" size="icon" className="h-11 w-11 shrink-0 rounded-full"
      disabled={!context.canRefresh || context.refreshing} title="Refresh Coach location"
      aria-label="Refresh Coach context" aria-busy={context.refreshing} onClick={() => void context.refresh()}>
      <RefreshCw aria-hidden="true" className={`h-4 w-4${context.refreshing ? ' motion-safe:animate-spin' : ''}`} />
    </Button>
  </section>;
}

let nextContextSession = 0;
export function CoachContextStatus({ snapshotId, coachSnapshotId }: { snapshotId?: string; coachSnapshotId?: string }) {
  const { user, token, sessionId } = useAuth();
  const session = useMemo(() => ++nextContextSession, [user?.userId, token, sessionId]);
  const referenceId = snapshotId || coachSnapshotId;
  const [open, setOpen] = useState(false);
  const query = useQuery<CoachContextProgress>({
    queryKey: ['coach-context-progress', user?.userId, session, snapshotId, coachSnapshotId],
    enabled: open && !!referenceId && !!user?.userId && !!token,
    queryFn: async ({ signal }) => {
      const query = new URLSearchParams({ summary: '1', ...(coachSnapshotId && { coachSnapshotId }) });
      const response = await fetch(`${API_ROUTES.CHAT.SEND}/context/${encodeURIComponent(referenceId!)}?${query}`, {
        signal, cache: 'no-store', headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error('Could not read saved Coach context');
      return response.json();
    },
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
  });
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <Button variant="outline" className="h-11 shrink-0 gap-1.5 rounded-full px-3 text-xs" aria-label="Coach details">
        <Info aria-hidden className="h-4 w-4" /><span className="hidden min-[360px]:inline">Details</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent align="end" collisionPadding={12} aria-label="Coach details"
      className="max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-[min(23rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl text-sm">
      {!referenceId ? <p>Refresh Coach location to get nearby advice.</p>
        : query.isError ? <div role="alert">Couldn’t check saved details. <button type="button" className="underline" onClick={() => void query.refetch()}>Retry</button></div>
          : !query.data ? <p role="status">Checking saved details…</p>
            : <CoachContextReadout progress={query.data} />}
    </PopoverContent>
  </Popover>;
}
