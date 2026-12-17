import type {
  CompletedGroupRideSummary,
  GroupRideTransportCategory,
} from './groupRideTypes';

/**
 * Phase 1 local persistence boundary for Group Ride recordings.
 *
 * Group Ride recordings must stay strictly separated from the main
 * Route Tracker `Journey` schema (`TrackingDatabase` in Room and
 * `chaTrack` IndexedDB store). Future phases will implement this
 * port backed by a dedicated local store without altering Route Tracker
 * recording tables or lock ownership.
 */
export const GROUP_RIDE_LOCAL_STORE_NAMESPACE = 'chatrack:group-ride-local:v1';

export interface GroupRideLocalTrackPoint {
  latitude: number;
  longitude: number;
  timestampMs: number;
  accuracyMeters: number | null;
  speedMps: number | null;
  headingDegrees: number | null;
}

export interface GroupRideLocalRecordingDraft {
  rideId: string;
  rideName: string;
  transportCategory: GroupRideTransportCategory;
  startedAtIso: string;
  endedAtIso: string | null;
  status: 'recording' | 'completed' | 'interrupted';
  points: GroupRideLocalTrackPoint[];
}

export interface LocalGroupRideStorePort {
  listCompletedRides(): Promise<CompletedGroupRideSummary[]>;
  getCompletedRideById(rideId: string): Promise<CompletedGroupRideSummary | null>;
  listRecoverableDrafts(): Promise<GroupRideLocalRecordingDraft[]>;
  appendTrackPoint(rideId: string, point: GroupRideLocalTrackPoint): Promise<void>;
  finalizeRideRecording(
    rideId: string,
    endedAtIso: string
  ): Promise<CompletedGroupRideSummary | null>;
}

export interface CompletedGroupRidePresentation {
  id: string;
  title: string;
  subtitle: string;
  hasSavedRoute: boolean;
}

export function toCompletedGroupRidePresentation(
  record: CompletedGroupRideSummary
): CompletedGroupRidePresentation {
  const destinationPart = record.destination ? `${record.destination} · ` : '';
  return {
    id: record.id,
    title: record.name,
    subtitle: `${destinationPart}${record.participantCount} riders`,
    hasSavedRoute: record.routeCoordinates.length >= 2,
  };
}
