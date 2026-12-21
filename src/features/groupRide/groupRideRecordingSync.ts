import {
  buildGroupRideLocalRecordId,
  type GroupRideNativeAuthCredentials,
  type StartLocalGroupRideInput,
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
  startRecording(
    input: StartLocalGroupRideInput
  ): Promise<{ started: boolean; localRecordId?: string; trackingSessionId?: string }>;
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
    >,
    participantUserId?: string | null
  ): Promise<void>;
  finalizeRideRecording(
    rideId: string,
    endedAtIso?: string,
    participantUserId?: string | null,
    status?: 'completed' | 'interrupted'
  ): Promise<unknown>;
}

export interface GroupRideFinalizationResult {
  finalized: boolean;
  error: string | null;
}

export interface GroupRideRecordingSyncState {
  activeRecordingId: string | null;
  activeLocalRecordId: string | null;
  activeRecordingUserId: string | null;
  activeTrackingSessionId: string | null;
  inFlightStartRideId: string | null;
  recordingError: string | null;
}

export interface GroupRideRecordingSyncOutcome {
  startedNow: boolean;
  isRecordingActive: boolean;
  activeRecordingId: string | null;
  activeLocalRecordId: string | null;
  activeTrackingSessionId: string | null;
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

function createTrackingSessionId(rideId: string, userId: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `grs-${rideId}-${userId}-${Date.now()}-${rand}`;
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
 * user-identity isolation, stable localRecordId/trackingSessionId propagation, retry safety,
 * metadata updates, and idempotent finalization for isolated Group Ride recording.
 */
export function createGroupRideRecordingSyncController(
  port: GroupRideRecordingSyncPort
) {
  const state: GroupRideRecordingSyncState = {
    activeRecordingId: null,
    activeLocalRecordId: null,
    activeRecordingUserId: null,
    activeTrackingSessionId: null,
    inFlightStartRideId: null,
    recordingError: null,
  };

  const inFlightFinalizations = new Map<string, Promise<GroupRideFinalizationResult>>();

  const clearActiveIdentity = () => {
    state.activeRecordingId = null;
    state.activeLocalRecordId = null;
    state.activeRecordingUserId = null;
    state.activeTrackingSessionId = null;
  };

  const runFinalization = (
    rideId: string,
    endedAtIso?: string,
    participantUserId?: string | null,
    status: 'completed' | 'interrupted' = 'completed'
  ): Promise<GroupRideFinalizationResult> => {
    const existing = inFlightFinalizations.get(rideId);
    if (existing) {
      return existing;
    }

    const promise = port
      .finalizeRideRecording(rideId, endedAtIso, participantUserId, status)
      .then(() => {
        state.recordingError = null;
        return { finalized: true, error: null };
      })
      .catch((err: unknown) => {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'Could not finalize the local Group Ride recording. Saved points remain on your device.';
        state.recordingError = message;
        return { finalized: false, error: message };
      })
      .finally(() => {
        inFlightFinalizations.delete(rideId);
      });

    inFlightFinalizations.set(rideId, promise);
    return promise;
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
      existingLocalRecordId?: string | null;
      existingTrackingSessionId?: string | null;
    }): Promise<GroupRideRecordingSyncOutcome> {
      const {
        liveActiveRide,
        userId,
        auth = null,
        forceRetry = false,
        shouldStartNew = true,
        hasExistingLocalRecording = false,
        existingLocalRecordId = null,
        existingTrackingSessionId = null,
      } = params;

      if (liveActiveRide && userId) {
        // Account switch isolation: never continue recording under a different user identity.
        if (
          state.activeRecordingId &&
          state.activeRecordingUserId &&
          state.activeRecordingUserId !== userId
        ) {
          clearActiveIdentity();
          state.recordingError = null;
        }

        const myRole = resolveParticipantRole(liveActiveRide, userId);
        const names = liveActiveRide.participants.map((p) => p.displayName);

        if (state.activeRecordingId && state.activeRecordingId !== liveActiveRide.id) {
          const previousId = state.activeRecordingId;
          const previousUserId = state.activeRecordingUserId;
          clearActiveIdentity();
          await runFinalization(previousId, undefined, previousUserId, 'completed');
        }

        if (state.activeRecordingId === liveActiveRide.id && !forceRetry) {
          await port
            .updateMetadata(
              liveActiveRide.id,
              {
                name: liveActiveRide.name,
                groupUsername: liveActiveRide.groupUsername ?? null,
                destination: liveActiveRide.destination ?? null,
                transportCategory: liveActiveRide.transportCategory,
                role: myRole,
                participantCount: Math.max(1, liveActiveRide.participants.length),
                participantNames: names,
              },
              userId
            )
            .catch(() => undefined);

          return {
            startedNow: false,
            isRecordingActive: true,
            activeRecordingId: state.activeRecordingId,
            activeLocalRecordId: state.activeLocalRecordId,
            activeTrackingSessionId: state.activeTrackingSessionId,
            recordingError: null,
          };
        }

        // Do not auto-start a brand-new recording from passive dashboard/lobby browsing.
        if (!forceRetry && !shouldStartNew && !hasExistingLocalRecording) {
          return {
            startedNow: false,
            isRecordingActive: false,
            activeRecordingId: null,
            activeLocalRecordId: null,
            activeTrackingSessionId: null,
            recordingError: state.recordingError,
          };
        }

        if (state.inFlightStartRideId === liveActiveRide.id) {
          return {
            startedNow: false,
            isRecordingActive: state.activeRecordingId === liveActiveRide.id,
            activeRecordingId: state.activeRecordingId,
            activeLocalRecordId: state.activeLocalRecordId,
            activeTrackingSessionId: state.activeTrackingSessionId,
            recordingError: state.recordingError,
          };
        }

        const nextSessionId =
          existingTrackingSessionId?.trim() ||
          (state.activeRecordingId === liveActiveRide.id && state.activeTrackingSessionId
            ? state.activeTrackingSessionId
            : createTrackingSessionId(liveActiveRide.id, userId));
        const nextLocalRecordId =
          existingLocalRecordId?.trim() ||
          (state.activeRecordingId === liveActiveRide.id && state.activeLocalRecordId
            ? state.activeLocalRecordId
            : buildGroupRideLocalRecordId(nextSessionId));

        state.inFlightStartRideId = liveActiveRide.id;
        try {
          const result = await port.startRecording({
            rideId: liveActiveRide.id,
            localRecordId: nextLocalRecordId,
            participantUserId: userId,
            trackingSessionId: nextSessionId,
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
            auth,
          });

          if (!result || result.started !== true) {
            throw new Error('Local Group Ride recording did not confirm startup.');
          }

          state.activeRecordingId = liveActiveRide.id;
          state.activeLocalRecordId = result.localRecordId ?? nextLocalRecordId;
          state.activeRecordingUserId = userId;
          state.activeTrackingSessionId = result.trackingSessionId ?? nextSessionId;
          state.recordingError = null;
          return {
            startedNow: true,
            isRecordingActive: true,
            activeRecordingId: state.activeRecordingId,
            activeLocalRecordId: state.activeLocalRecordId,
            activeTrackingSessionId: state.activeTrackingSessionId,
            recordingError: null,
          };
        } catch (err) {
          if (state.activeRecordingId === liveActiveRide.id) {
            clearActiveIdentity();
          }
          state.recordingError = toUserFacingRecordingError(err);
          return {
            startedNow: false,
            isRecordingActive: false,
            activeRecordingId: state.activeRecordingId,
            activeLocalRecordId: state.activeLocalRecordId,
            activeTrackingSessionId: state.activeTrackingSessionId,
            recordingError: state.recordingError,
          };
        } finally {
          if (state.inFlightStartRideId === liveActiveRide.id) {
            state.inFlightStartRideId = null;
          }
        }
      }

      let finalizationError: string | null = null;
      if (state.activeRecordingId) {
        const endingId = state.activeRecordingId;
        const endingUserId = state.activeRecordingUserId;
        clearActiveIdentity();
        if (userId && (!endingUserId || endingUserId === userId)) {
          const res = await runFinalization(endingId, undefined, userId, 'completed');
          finalizationError = res.error;
        } else {
          state.recordingError = null;
        }
      } else {
        clearActiveIdentity();
        state.recordingError = null;
      }

      return {
        startedNow: false,
        isRecordingActive: false,
        activeRecordingId: null,
        activeLocalRecordId: null,
        activeTrackingSessionId: null,
        recordingError: finalizationError,
      };
    },

    async finalizeExplicitly(
      rideId: string,
      endedAtIso?: string,
      participantUserId?: string | null,
      status: 'completed' | 'interrupted' = 'completed'
    ): Promise<GroupRideFinalizationResult> {
      const effectiveUserId = participantUserId ?? state.activeRecordingUserId;
      if (state.activeRecordingId === rideId) {
        clearActiveIdentity();
      }
      if (state.inFlightStartRideId === rideId) {
        state.inFlightStartRideId = null;
      }
      return runFinalization(rideId, endedAtIso, effectiveUserId, status);
    },

    clearError(): void {
      state.recordingError = null;
    },
  };
}
