import { LoaderCircle } from 'lucide-react';
import type { PipelinePhase } from '@/types/co-pilot';

interface SmartBlocksStatusProps {
  strategyReady: boolean;
  isStrategyFetching: boolean;
  hasBlocks: boolean;
  isBlocksLoading: boolean;
  blocksError?: Error | null;
  timeElapsedMs?: number;
  snapshotId?: string | null;
  enrichmentProgress?: number;
  enrichmentPhase?: 'idle' | 'strategy' | 'blocks';
  pipelinePhase?: PipelinePhase;
}

export function SmartBlocksStatus({ strategyReady, hasBlocks, isBlocksLoading, blocksError, pipelinePhase }: SmartBlocksStatusProps) {
  // Strategy preparation and results already own their own status above.
  if (!strategyReady || hasBlocks || !isBlocksLoading || blocksError) return null;
  const message = pipelinePhase === 'routing' ? 'Checking drive times…'
    : pipelinePhase === 'places' ? 'Checking venue details…' : 'Finding nearby venues…';
  return (
    <p className="flex items-center gap-2 py-3 text-sm text-muted-foreground" data-testid="smart-blocks-status" role="status">
      <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
      {message}
    </p>
  );
}
