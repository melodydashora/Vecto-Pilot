import { Check, LoaderCircle } from 'lucide-react';
import type { useStrategyLoadingMessages } from '@/hooks/useStrategyLoadingMessages';

interface StrategyPreparationStatusProps {
  phase: 'preparing' | 'starting' | 'generating' | 'ready';
  progress: number;
  checkingSession?: boolean;
  messages: ReturnType<typeof useStrategyLoadingMessages>;
}

export function StrategyPreparationStatus({ phase, progress, checkingSession, messages }: StrategyPreparationStatusProps) {
  const ready = phase === 'ready';
  const generating = phase === 'generating';
  const title = checkingSession ? 'Checking your session'
    : ready ? 'Ready for your Strategy'
    : phase === 'preparing' ? 'Preparing location and Briefing'
    : phase === 'starting' ? 'Starting your Strategy' : messages.text || 'Preparing your Strategy';
  const determinate = generating && Number.isFinite(progress) && progress > 0 && progress < 100;

  return (
    <div className="mb-3 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-950/50 dark:text-blue-100"
      data-testid={generating ? 'strategy-pending-card' : ready ? 'strategy-ready-status' : 'strategy-preparation-status'}>
      <div className="flex items-center gap-2 font-medium" role="status" data-testid={ready ? 'strategy-ready-card' : undefined}>
        {ready ? <Check className="size-4" aria-hidden="true" /> :
          <LoaderCircle className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
        {title}
      </div>
      {!ready && <div role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={determinate ? progress : undefined} className="mt-2 h-1 overflow-hidden rounded-full bg-blue-200 dark:bg-blue-900">
        <div className={`h-full rounded-full bg-blue-600 dark:bg-blue-400 ${determinate ? 'motion-safe:transition-all' : 'w-1/3 motion-safe:animate-pulse'}`}
          style={determinate ? { width: `${progress}%` } : undefined} />
      </div>}
    </div>
  );
}
