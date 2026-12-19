import type {
  GroupRideNativeAuthCredentials,
  StartLocalGroupRideInput,
} from '../../services/groupRide/groupRideLocalHistoryStore';
import type { GroupRideSession } from './groupRideTypes';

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

/**
 * Coordinates confirmed start, duplicate suppression, retry safety, metadata updates,
 * and idempotent finalization for isolated Group Ride recording without ever marking
 * a ride as actively recording unless the backing store confirms `started: true`.
 */
export function createGroupRideRecordingSyncController(
  port: GroupRideRecordingSyncPort
) {
  const state: GroupRideRecordingSyncState = {
    activeRecordingId: null,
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
    }): Promise<GroupRideRecordingSyncOutcome> {
      const { liveActiveRide, userId, auth = null, forceRetry = false } = params;

      if (liveActiveRide && userId) {
        const myRole = resolveParticipantRole(liveActiveRide, userId);
        const names = liveActiveRide.participants.map((p) => p.displayName);

        if (state.activeRecordingId && state.activeRecordingId !== liveActiveRide.id) {
          const previousId = state.activeRecordingId;
          state.activeRecordingId = null;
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

        if (state.inFlightStartRideId === liveActiveRide.id) {
          return {
            startedNow: false,
            isRecordingActive: state.activeRecordingId === liveActiveRide.id,
            activeRecordingId: state.activeRecordingId,
            recordingError: state.recordingError,
          };
        }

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
            auth,
          });

          if (!result || result.started !== true) {
            throw new Error('Local Group Ride recording did not confirm startup.');
          }

          state.activeRecordingId = liveActiveRide.id;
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
        state.recordingError = null;
        if (userId) {
          await port.finalizeRideRecording(endingId).catch(() => null);
        }
      } else {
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
