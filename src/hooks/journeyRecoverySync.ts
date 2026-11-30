import type { JourneyMetadata } from '../types/journey';
import type { TrackingPhase } from '../services/gps/TrackingEngine';

export function formatRecoveryError(
  failedCount: number,
  errors: string[]
): string | null {
  if (errors.length > 0) {
    return errors[0];
  }
  if (failedCount === 1) {
    return '1 interrupted journey could not be recovered automatically and was preserved untouched.';
  }
  if (failedCount > 1) {
    return `${failedCount} interrupted journeys could not be recovered automatically and were preserved untouched.`;
  }
  return null;
}

export function mergeRecoveredJourneys(
  existing: JourneyMetadata[],
  incoming: JourneyMetadata[]
): JourneyMetadata[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, JourneyMetadata>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values()).sort((a, b) => b.startedAt - a.startedAt);
}

export function shouldReconcileOnResume(params: {
  isNativeAndroid: boolean;
  currentPhase: TrackingPhase;
  hasRecoveryError: boolean;
}): boolean {
  if (params.hasRecoveryError) {
    return true;
  }
  return params.isNativeAndroid && params.currentPhase === 'idle';
}
