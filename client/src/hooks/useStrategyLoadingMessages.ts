import type { PipelinePhase } from '@/types/co-pilot';

// Only describe the reported phase. A timer cannot tell which task ran.
const labels: Partial<Record<PipelinePhase, string>> = {
  starting: 'Starting your Strategy',
  resolving: 'Checking your location',
  analyzing: 'Reviewing your Briefing',
  immediate: 'Preparing your Strategy',
  venues: 'Finding nearby venues',
  routing: 'Checking drive times',
  places: 'Checking venue details',
  verifying: 'Verifying events',
  enriching: 'Checking venue details',
  complete: 'Loading your Strategy',
};

export function useStrategyLoadingMessages({ pipelinePhase }: {
  pipelinePhase?: PipelinePhase | null;
  timeRemainingText?: string | null;
}) {
  return { text: (pipelinePhase && labels[pipelinePhase]) || 'Preparing your Strategy' };
}
