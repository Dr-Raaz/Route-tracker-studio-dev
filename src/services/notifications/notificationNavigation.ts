export type AndroidPushNotificationPayload = {
  type?: string | null;
  conversationId?: string;
  sessionId?: string;
  groupRideId?: string;
  groupRideAlertId?: string;
  groupRideAlertKind?: string;
};

export type AndroidPushNotificationDestination =
  | 'friends'
  | 'chat'
  | 'live'
  | 'family'
  | 'group-ride';

/** Keep notification taps intentionally simple until deeper destinations are implemented. */
export function getAndroidPushNotificationDestination(
  payload: AndroidPushNotificationPayload
): AndroidPushNotificationDestination | null {
  const type = payload.type?.trim();
  if (!type) return null;
  if (type === 'friend_request') return 'friends';
  if (type === 'tracking_route') return 'live';
  if (type === 'live_share_family') return 'family';
  if (type === 'group_ride_update' || type === 'group_ride_alert') return 'group-ride';
  if (type === 'live_share_chat' || type === 'chat_message' || type.startsWith('location_')) {
    return 'chat';
  }
  return null;
}
