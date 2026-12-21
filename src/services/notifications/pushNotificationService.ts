import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';

type PushEvent =
  | { kind: 'chat_message'; message_id: string }
  | { kind: 'friend_request'; request_id: string }
  | { kind: 'location_request'; session_id: string }
  | { kind: 'group_ride_event'; event_id: string }
  | { kind: 'group_ride_alert'; alert_id: string };

/**
 * Push is best-effort: notification delivery must never turn a successful
 * chat/friend/location action into a failed user operation.
 */
export async function requestPushNotification(
  client: SupabaseClient<Database>,
  event: PushEvent
): Promise<void> {
  try {
    const { error } = await client.functions.invoke('send-push-notification', {
      body: event,
    });
    if (error) {
      // The recipient may have no registered device yet. Keep the primary
      // product action successful and let Supabase Realtime handle foreground UI.
      console.warn('[push] Notification request was not delivered.', error.message);
    }
  } catch (error) {
    console.warn('[push] Notification request failed.', error);
  }
}
