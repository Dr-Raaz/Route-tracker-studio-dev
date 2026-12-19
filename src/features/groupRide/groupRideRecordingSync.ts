import type {
  GroupRideNativeAuthCredentials,
  StartLocalGroupRideInput,
} from '../../services/groupRide/groupRideLocalHistoryStore';
import type { GroupRideSession } from './groupRideTypes';

export type GroupRideTrackingPhase =
  | 'idle'
  | 'acquiring'
  | 'active'
  | 'signal_unavailable'
  | 'permission_missing'
  | 'location_disabled'
  | 'stopped'
  | 'error';

export interface GroupRideTrackingStatus {
  phase: GroupRideTrackingPhase;
  sampleCount: number;
  lastSampleTimestampMs: number | null;
  isLocationAvailable: boolean;
  locationServicesEnabled: boolean;
  lastError: string | null;
}

export const INITIAL_GROUP_RIDE_TRACKING_STATUS: GroupRideTrackingStatus = {
  phase: 'idle',
  sampleCount: 0,
  lastSampleTimestampMs: null,
  isLocationAvailable: true,
  locationServicesEnabled: true,
  lastError: null,
};

export interface GroupRideRecordingSyncPort {
  startRecording(input: StartLocalGroupRideInput): Promise<{ started: boolean }>;
  updateMetadata(
    rideId: string,
    patch: Partial<
      Pick<
        StartLocalGroupRideInput,
        | 'name'
        | 'groupUsername'
        | 'destination'
        | 'transportCategory'
        | 'role'
        | 'participantCount'
        | 'participantNames'
      >
    >
  ): Promise<void>;
  finalizeRideRecording(rideId: string, endedAtIso?: string): Promise<unknown>;
}

export interface GroupRideRecordingSyncState {
  activeRecordingId: string | null;
  activeRecordingUserId: string | null;
  activeTrackingSessionId: string | null;
  inFlightStartRideId: string | null;
  recordingError: string | null;
}

export interface GroupRideRecordingSyncOutcome {
  startedNow: boolean;
  isRecordingActive: boolean;
  activeRecordingId: string | null;
  recordingError: string | null;
}

function resolveParticipantRole(
  ride: GroupRideSession,
  userId: string
): 'leader' | 'sweep' | 'rider' {
  const myParticipant = ride.participants.find((p) => p.userId === userId);
  if (myParticipant?.role) return myParticipant.role;
  if (ride.leaderUserId === userId) return 'leader';
  if (ride.sweepUserId === userId) return 'sweep';
  return 'rider';
}

function toUserFacingRecordingError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim();
  }
  return 'Could not start local Group Ride recording. Tap Retry to try again.';
}

function createTrackingSessionId(rideId: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `grs-${rideId}-${Date.now()}-${rand}`;
}

/**
 * Classifies browser GeolocationPositionError codes into honest Phase 3 UI status states.
 * Standard codes: 1 = PERMISSION_DENIED, 2 = POSITION_UNAVAILABLE, 3 = TIMEOUT.
 */
export function classifyGeolocationError(
  err: { code?: number; message?: string } | null | undefined
): {
  phase: GroupRideTrackingPhase;
  isLocationAvailable: boolean;
  message: string;
} {
  if (err?.code === 1) {
    return {
      phase: 'permission_missing',
      isLocationAvailable: false,
      message: 'Location permission is required to record GPS points for this Group Ride.',
    };
  }
  if (err?.code === 2) {
    return {
      phase: 'signal_unavailable',
      isLocationAvailable: false,
      message: 'GPS signal is temporarily unavailable. Saved points remain safe.',
    };
  }
  if (err?.code === 3) {
    return {
      phase: 'signal_unavailable',
      isLocationAvailable: false,
      message: 'Still waiting for a GPS fix. Saved points remain safe.',
    };
  }
  return {
    phase: 'signal_unavailable',
    isLocationAvailable: false,
    message:
      err?.message?.trim() || 'GPS location is temporarily unavailable. Saved points remain safe.',
  };
}

/**
 * Coordinates confirmed start, explicit start-intent gating, duplicate suppression,
 * user-identity isolation, retry safety, metadata updates, and idempotent finalization
 * for isolated Group Ride recording without ever marking a ride as actively recording
 * unless the backing store confirms `started: true`.
 */
export function createGroupRideRecordingSyncController(
  port: GroupRideRecordingSyncPort
) {
  const state: GroupRideRecordingSyncState = {
    activeRecordingId: null,
    activeRecordingUserId: null,
    activeTrackingSessionId: null,
    inFlightStartRideId: null,
    recordingError: null,
  };

  return {
    getState(): GroupRideRecordingSyncState {
      return { ...state };
    },

    async sync(params: {
      liveActiveRide: GroupRideSession | null;
      userId: string | null;
      auth?: GroupRideNativeAuthCredentials | null;
      forceRetry?: boolean;
      shouldStartNew?: boolean;
      hasExistingLocalRecording?: boolean;
    }): Promise<GroupRideRecordingSyncOutcome> {
      const {
        liveActiveRide,
        userId,
        auth = null,
        forceRetry = false,
        shouldStartNew = true,
        hasExistingLocalRecording = false,
      } = params;

      if (liveActiveRide && userId) {
        // Account switch isolation: never continue recording under a different user identity.
        if (
          state.activeRecordingId &&
          state.activeRecordingUserId &&
          state.activeRecordingUserId !== userId
        ) {
          state.activeRecordingId = null;
          state.activeRecordingUserId = null;
          state.activeTrackingSessionId = null;
          state.recordingError = null;
        }

        const myRole = resolveParticipantRole(liveActiveRide, userId);
        const names = liveActiveRide.participants.map((p) => p.displayName);

        if (state.activeRecordingId && state.activeRecordingId !== liveActiveRide.id) {
          const previousId = state.activeRecordingId;
          state.activeRecordingId = null;
          state.activeRecordingUserId = null;
          state.activeTrackingSessionId = null;
          await port.finalizeRideRecording(previousId).catch(() => null);
        }

        if (state.activeRecordingId === liveActiveRide.id && !forceRetry) {
          await port
            .updateMetadata(liveActiveRide.id, {
              name: liveActiveRide.name,
              groupUsername: liveActiveRide.groupUsername ?? null,
              destination: liveActiveRide.destination ?? null,
              transportCategory: liveActiveRide.transportCategory,
              role: myRole,
              participantCount: Math.max(1, liveActiveRide.participants.length),
              participantNames: names,
            })
            .catch(() => undefined);

          return {
            startedNow: false,
            isRecordingActive: true,
            activeRecordingId: state.activeRecordingId,
            recordingError: null,
          };
        }

        // Do not auto-start a brand-new recording from passive dashboard/lobby browsing.
        // Only start when explicitly entering the tracking experience, retrying, or recovering
        // an already-active local recording for this still-active ride.
        if (!forceRetry && !shouldStartNew && !hasExistingLocalRecording) {
          return {
            startedNow: false,
            isRecordingActive: false,
            activeRecordingId: null,
            recordingError: state.recordingError,
          };
        }

        if (state.inFlightStartRideId === liveActiveRide.id) {
          return {
            startedNow: false,
            isRecordingActive: state.activeRecordingId === liveActiveRide.id,
            activeRecordingId: state.activeRecordingId,
            recordingError: state.recordingError,
          };
        }

        const nextSessionId =
          state.activeRecordingId === liveActiveRide.id && state.activeTrackingSessionId
            ? state.activeTrackingSessionId
            : createTrackingSessionId(liveActiveRide.id);

        state.inFlightStartRideId = liveActiveRide.id;
        try {
          const result = await port.startRecording({
            rideId: liveActiveRide.id,
            name: liveActiveRide.name,
            groupUsername: liveActiveRide.groupUsername ?? null,
            destination: liveActiveRide.destination ?? null,
            transportCategory: liveActiveRide.transportCategory,
            role: myRole,
            participantCount: Math.max(1, liveActiveRide.participants.length),
            participantNames: names,
            startedAtMs: liveActiveRide.startedAtIso
              ? Date.parse(liveActiveRide.startedAtIso) || Date.now()
              : Date.now(),
            participantUserId: userId,
            trackingSessionId: nextSessionId,
            auth,
          });

          if (!result || result.started !== true) {
            throw new Error('Local Group Ride recording did not confirm startup.');
          }

          state.activeRecordingId = liveActiveRide.id;
          state.activeRecordingUserId = userId;
          state.activeTrackingSessionId = nextSessionId;
          state.recordingError = null;
          return {
            startedNow: true,
            isRecordingActive: true,
            activeRecordingId: state.activeRecordingId,
            recordingError: null,
          };
        } catch (err) {
          // Never mark the ride as actively recording unless startup succeeded.
          if (state.activeRecordingId === liveActiveRide.id) {
            state.activeRecordingId = null;
            state.activeRecordingUserId = null;
            state.activeTrackingSessionId = null;
          }
          state.recordingError = toUserFacingRecordingError(err);
          return {
            startedNow: false,
            isRecordingActive: false,
            activeRecordingId: state.activeRecordingId,
            recordingError: state.recordingError,
          };
        } finally {
          if (state.inFlightStartRideId === liveActiveRide.id) {
            state.inFlightStartRideId = null;
          }
        }
      }

      if (state.activeRecordingId) {
        const endingId = state.activeRecordingId;
        state.activeRecordingId = null;
        state.activeRecordingUserId = null;
        state.activeTrackingSessionId = null;
        state.recordingError = null;
        if (userId) {
          await port.finalizeRideRecording(endingId).catch(() => null);
        }
      } else {
        state.activeRecordingUserId = null;
        state.activeTrackingSessionId = null;
        state.recordingError = null;
      }

      return {
        startedNow: false,
        isRecordingActive: false,
        activeRecordingId: null,
        recordingError: null,
      };
    },

    async finalizeExplicitly(rideId: string, endedAtIso?: string): Promise<void> {
      if (state.activeRecordingId === rideId) {
        state.activeRecordingId = null;
        state.activeRecordingUserId = null;
        state.activeTrackingSessionId = null;
      }
      if (state.inFlightStartRideId === rideId) {
        state.inFlightStartRideId = null;
      }
      state.recordingError = null;
      await port.finalizeRideRecording(rideId, endedAtIso).catch(() => null);
    },

    clearError(): void {
      state.recordingError = null;
    },
  };
}
