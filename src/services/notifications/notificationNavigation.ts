export type AndroidPushNotificationPayload = {
  type?: string | null;
  conversationId?: string;
  sessionId?: string;
};

export type AndroidPushNotificationDestination = 'friends' | 'chat';

/** Keep notification taps intentionally simple until deeper destinations are implemented. */
export function getAndroidPushNotificationDestination(
  payload: AndroidPushNotificationPayload
): AndroidPushNotificationDestination | null {
  const type = payload.type?.trim();
  if (!type) return null;
  if (type === 'friend_request') return 'friends';
  if (type === 'chat_message' || type.startsWith('location_')) return 'chat';
  return null;
}
