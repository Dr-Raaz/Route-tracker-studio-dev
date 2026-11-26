import type { NativeSampleIdentity } from '../types/gps';

export interface ChronologicalComparable {
  timestamp: number;
  nativeSampleId?: number;
  nativeOrdinal?: number | null;
  sequence: number;
}

export function normalizeNativeSampleKey(sampleKey: string | null | undefined): string | null {
  if (typeof sampleKey !== 'string') return null;
  const trimmed = sampleKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function compareChronologicalRecords(
  a: ChronologicalComparable,
  b: ChronologicalComparable
): number {
  if (a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }

  const aIsNative = a.nativeSampleId !== undefined;
  const bIsNative = b.nativeSampleId !== undefined;
  if (aIsNative !== bIsNative) {
    return aIsNative ? 1 : -1;
  }

  if (aIsNative && bIsNative) {
    const ordA = a.nativeOrdinal ?? Number.MAX_SAFE_INTEGER;
    const ordB = b.nativeOrdinal ?? Number.MAX_SAFE_INTEGER;
    if (ordA !== ordB) {
      return ordA - ordB;
    }
    if (a.nativeSampleId! !== b.nativeSampleId!) {
      return a.nativeSampleId! - b.nativeSampleId!;
    }
  }

  return a.sequence - b.sequence;
}

export function toNativeSampleIdentity(raw: {
  id: number;
  ordinal: number | null;
  sampleKey: string;
}): NativeSampleIdentity {
  return {
    nativeSampleId: raw.id,
    nativeOrdinal: raw.ordinal,
    nativeSampleKey: raw.sampleKey,
  };
}
