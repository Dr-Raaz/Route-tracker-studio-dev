import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';

export type ChatInvalidationKind = 'message_created' | 'read_updated' | 'receipt_updated' | 'message_deleted' | 'conversation_deleted' | 'reaction_updated';

export interface ChatInvalidationEvent {
  kind: ChatInvalidationKind;
  conversationId: string;
  messageId: string | null;
}

export type FriendInvalidationKind =
  | 'friend_request_created'
  | 'friend_request_updated'
  | 'friendship_removed';

export interface FriendInvalidationEvent {
  kind: FriendInvalidationKind;
  requestId: string | null;
}

export type LocationShareInvalidationKind =
  | 'location_share_requested'
  | 'location_share_accepted'
  | 'location_share_declined'
  | 'location_share_ended'
  | 'location_share_extended'
  | 'location_share_expired'
  | 'location_share_canceled'
  | 'location_share_pause_changed';

export interface LocationShareInvalidationEvent {
  kind: LocationShareInvalidationKind;
  sessionId: string;
}

export type FamilyInvalidationKind =
  | 'family_invitation_created'
  | 'family_invitation_updated'
  | 'family_membership_revoked'
  | 'family_location_pause_changed';

export interface FamilyInvalidationEvent {
  kind: FamilyInvalidationKind;
  invitationId: string | null;
}

export type GroupRideInvalidationKind =
  | 'ride_updated'
  | 'participant_joined'
  | 'participant_left'
  | 'role_updated';

export interface GroupRideInvalidationEvent {
  kind: GroupRideInvalidationKind;
  rideId: string;
}

export interface GroupRideLocationUpdatedEvent {
  ride_id: string;
  user_id: string;
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
  heading: number | null;
  speed: number | null;
  captured_at: string;
  updated_at: string;
  server_now: string;
}

export type GroupRideAlertInvalidationKind =
  | 'alert_created'
  | 'alert_acknowledged'
  | 'sos_resolved';

export interface GroupRideAlertUpdatedEvent {
  kind: GroupRideAlertInvalidationKind;
  rideId: string;
  alertId: string;
  alertKind: 'fuel' | 'break' | 'help' | 'sos';
  status: 'active' | 'resolved' | 'cancelled';
  senderUserId: string;
  actorUserId: string;
  updatedAt: string;
}

export interface UserRealtimeCallbacks {
  onChatInvalidation: (event: ChatInvalidationEvent) => void;
  onFriendInvalidation?: (event: FriendInvalidationEvent) => void;
  onLocationShareInvalidation?: (event: LocationShareInvalidationEvent) => void;
  onFamilyInvalidation?: (event: FamilyInvalidationEvent) => void;
  onGroupRideInvalidation?: (event: GroupRideInvalidationEvent) => void;
  onGroupRideLocationUpdated?: (event: GroupRideLocationUpdatedEvent) => void;
  onGroupRideAlertUpdated?: (event: GroupRideAlertUpdatedEvent) => void;
  onSubscribed?: () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export function getUserRealtimeTopic(userId: string): string {
  return `user:${userId}`;
}

export function parseChatInvalidationPayload(raw: unknown): ChatInvalidationEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const kind = payload.kind;
  if (kind !== 'message_created' && kind !== 'read_updated' && kind !== 'receipt_updated' && kind !== 'message_deleted' && kind !== 'conversation_deleted' && kind !== 'reaction_updated') {
    return null;
  }

  const conversationId = typeof payload.conversation_id === 'string' ? payload.conversation_id.trim() : '';
  if (!conversationId) {
    return null;
  }

  const messageId =
    typeof payload.message_id === 'string' && payload.message_id.trim().length > 0
      ? payload.message_id.trim()
      : null;

  return {
    kind,
    conversationId,
    messageId,
  };
}

export function parseFriendInvalidationPayload(raw: unknown): FriendInvalidationEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const kind = payload.kind;
  if (
    kind !== 'friend_request_created' &&
    kind !== 'friend_request_updated' &&
    kind !== 'friendship_removed'
  ) {
    return null;
  }

  const requestId =
    typeof payload.request_id === 'string' && payload.request_id.trim().length > 0
      ? payload.request_id.trim()
      : null;

  return {
    kind,
    requestId,
  };
}

const VALID_LOCATION_SHARE_KINDS: ReadonlySet<LocationShareInvalidationKind> = new Set([
  'location_share_requested',
  'location_share_accepted',
  'location_share_declined',
  'location_share_ended',
  'location_share_extended',
  'location_share_expired',
  'location_share_canceled',
  'location_share_pause_changed',
]);

export function parseLocationShareInvalidationPayload(
  raw: unknown
): LocationShareInvalidationEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const kind = payload.kind;
  if (
    typeof kind !== 'string' ||
    !VALID_LOCATION_SHARE_KINDS.has(kind as LocationShareInvalidationKind)
  ) {
    return null;
  }

  const sessionId = typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
  if (!sessionId) {
    return null;
  }

  return {
    kind: kind as LocationShareInvalidationKind,
    sessionId,
  };
}

export function parseFamilyInvalidationPayload(raw: unknown): FamilyInvalidationEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const kind = payload.kind;
  if (
    kind !== 'family_invitation_created' &&
    kind !== 'family_invitation_updated' &&
    kind !== 'family_membership_revoked' &&
    kind !== 'family_location_pause_changed'
  ) {
    return null;
  }

  const invitationId =
    typeof payload.invitation_id === 'string' && payload.invitation_id.trim().length > 0
      ? payload.invitation_id.trim()
      : null;

  return {
    kind,
    invitationId,
  };
}

export function parseGroupRideInvalidationPayload(
  raw: unknown
): GroupRideInvalidationEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const kind = payload.kind;
  if (
    kind !== 'ride_updated' &&
    kind !== 'participant_joined' &&
    kind !== 'participant_left' &&
    kind !== 'role_updated'
  ) {
    return null;
  }

  const rideId = typeof payload.ride_id === 'string' ? payload.ride_id.trim() : '';
  if (!rideId) {
    return null;
  }

  return {
    kind,
    rideId,
  };
}

function parseOptionalFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

export function parseGroupRideLocationUpdatedPayload(
  raw: unknown
): GroupRideLocationUpdatedEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const rideId = typeof payload.ride_id === 'string' ? payload.ride_id.trim() : '';
  const userId = typeof payload.user_id === 'string' ? payload.user_id.trim() : '';
  const latitude = payload.latitude;
  const longitude = payload.longitude;
  const capturedAt = typeof payload.captured_at === 'string' ? payload.captured_at.trim() : '';
  if (
    !rideId ||
    !userId ||
    typeof latitude !== 'number' ||
    !Number.isFinite(latitude) ||
    typeof longitude !== 'number' ||
    !Number.isFinite(longitude) ||
    !capturedAt
  ) {
    return null;
  }

  const updatedAt =
    typeof payload.updated_at === 'string' && payload.updated_at.trim().length > 0
      ? payload.updated_at.trim()
      : capturedAt;
  const serverNow =
    typeof payload.server_now === 'string' && payload.server_now.trim().length > 0
      ? payload.server_now.trim()
      : updatedAt;

  return {
    ride_id: rideId,
    user_id: userId,
    latitude,
    longitude,
    accuracy_m: parseOptionalFiniteNumber(payload.accuracy_m),
    heading: parseOptionalFiniteNumber(payload.heading),
    speed: parseOptionalFiniteNumber(payload.speed),
    captured_at: capturedAt,
    updated_at: updatedAt,
    server_now: serverNow,
  };
}

export function parseGroupRideAlertUpdatedPayload(
  raw: unknown
): GroupRideAlertUpdatedEvent | null {
  const outer = asRecord(raw);
  if (!outer) return null;

  const payload = asRecord(outer.payload) ?? outer;
  const kind = payload.kind;
  if (
    kind !== 'alert_created' &&
    kind !== 'alert_acknowledged' &&
    kind !== 'sos_resolved'
  ) {
    return null;
  }

  const alertKind = payload.alert_kind;
  if (
    alertKind !== 'fuel' &&
    alertKind !== 'break' &&
    alertKind !== 'help' &&
    alertKind !== 'sos'
  ) {
    return null;
  }

  const status = payload.status;
  if (status !== 'active' && status !== 'resolved' && status !== 'cancelled') {
    return null;
  }

  const rideId = typeof payload.ride_id === 'string' ? payload.ride_id.trim() : '';
  const alertId = typeof payload.alert_id === 'string' ? payload.alert_id.trim() : '';
  const senderUserId =
    typeof payload.sender_user_id === 'string' ? payload.sender_user_id.trim() : '';
  const actorUserId =
    typeof payload.actor_user_id === 'string' ? payload.actor_user_id.trim() : senderUserId;
  const updatedAt =
    typeof payload.updated_at === 'string' ? payload.updated_at.trim() : '';

  if (!rideId || !alertId || !senderUserId || !updatedAt) {
    return null;
  }

  return {
    kind,
    rideId,
    alertId,
    alertKind,
    status,
    senderUserId,
    actorUserId,
    updatedAt,
  };
}

export function subscribeToUserRealtimeChannel(
  client: SupabaseClient<Database>,
  userId: string,
  callbacks: UserRealtimeCallbacks
): () => void {
  let active = true;
  const topic = getUserRealtimeTopic(userId);
  const channel = client.channel(topic, {
    config: { private: true },
  });

  channel.on('broadcast', { event: 'chat_invalidation' }, (rawPayload) => {
    if (!active) return;
    const parsed = parseChatInvalidationPayload(rawPayload);
    if (parsed) {
      callbacks.onChatInvalidation(parsed);
    }
  });

  if (callbacks.onFriendInvalidation) {
    channel.on('broadcast', { event: 'friend_invalidation' }, (rawPayload) => {
      if (!active) return;
      const parsed = parseFriendInvalidationPayload(rawPayload);
      if (parsed) {
        callbacks.onFriendInvalidation?.(parsed);
      }
    });
  }

  if (callbacks.onLocationShareInvalidation) {
    channel.on('broadcast', { event: 'location_share_invalidation' }, (rawPayload) => {
      if (!active) return;
      const parsed = parseLocationShareInvalidationPayload(rawPayload);
      if (parsed) {
        callbacks.onLocationShareInvalidation?.(parsed);
      }
    });
  }

  if (callbacks.onFamilyInvalidation) {
    channel.on('broadcast', { event: 'family_invalidation' }, (rawPayload) => {
      if (!active) return;
      const parsed = parseFamilyInvalidationPayload(rawPayload);
      if (parsed) {
        callbacks.onFamilyInvalidation?.(parsed);
      }
    });
  }

  if (callbacks.onGroupRideInvalidation) {
    channel.on('broadcast', { event: 'group_ride_invalidation' }, (rawPayload) => {
      if (!active) return;
      const parsed = parseGroupRideInvalidationPayload(rawPayload);
      if (parsed) {
        callbacks.onGroupRideInvalidation?.(parsed);
      }
    });
  }

  if (callbacks.onGroupRideLocationUpdated) {
    channel.on('broadcast', { event: 'group_ride_location_updated' }, (rawPayload) => {
      if (!active) return;
      const parsed = parseGroupRideLocationUpdatedPayload(rawPayload);
      if (parsed) {
        callbacks.onGroupRideLocationUpdated?.(parsed);
      }
    });
  }

  if (callbacks.onGroupRideAlertUpdated) {
    channel.on('broadcast', { event: 'group_ride_alert_updated' }, (rawPayload) => {
      if (!active) return;
      const parsed = parseGroupRideAlertUpdatedPayload(rawPayload);
      if (parsed) {
        callbacks.onGroupRideAlertUpdated?.(parsed);
      }
    });
  }

  const subscribeChannel = () => {
    if (!active) return;
    channel.subscribe((status) => {
      if (!active) return;
      if (status === 'SUBSCRIBED') {
        callbacks.onSubscribed?.();
      }
    });
  };

  void (async () => {
    try {
      const { data } = await client.auth.getSession();
      if (!active) return;
      const accessToken = data.session?.access_token;
      if (accessToken && typeof client.realtime?.setAuth === 'function') {
        await Promise.resolve(client.realtime.setAuth(accessToken));
      }
    } catch {
      // Preserve fallback subscribe attempt only while subscription remains active.
    }
    subscribeChannel();
  })();

  return () => {
    active = false;
    void client.removeChannel(channel);
  };
}
