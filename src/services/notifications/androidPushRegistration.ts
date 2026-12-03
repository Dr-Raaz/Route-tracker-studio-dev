import { Capacitor, registerPlugin } from '@capacitor/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';

interface WaylinePushPlugin {
  requestPermission(): Promise<{ granted: boolean }>;
  getToken(): Promise<{ token: string }>;
  getLaunchNotification(): Promise<{ type?: string; conversationId?: string; sessionId?: string }>;
  addListener(eventName: 'notificationTap', listenerFunc: (payload: { type?: string; conversationId?: string; sessionId?: string }) => void): Promise<{ remove: () => Promise<void> }>;
  setActiveConversation(options: { conversationId: string | null }): Promise<void>;
}

const WaylinePush = registerPlugin<WaylinePushPlugin>('WaylinePush');

export async function registerAndroidPushDevice(
  client: SupabaseClient<Database>,
  userId: string,
  isCurrentSession: () => boolean = () => true
): Promise<void> {
  if (!isCurrentSession()) return;

  const permission = await WaylinePush.requestPermission();
  if (!permission.granted || !isCurrentSession()) return;

  const { token } = await WaylinePush.getToken();
  if (!token?.trim() || !isCurrentSession()) return;

  // Do not associate a token with a stale user if the account changed mid-registration.
  const { data, error: sessionError } = await client.auth.getUser();
  if (sessionError) throw sessionError;
  if (!isCurrentSession() || data.user?.id !== userId) return;

  const now = new Date().toISOString();
  const { error } = await client.from('push_devices').upsert(
    {
      user_id: userId,
      token,
      platform: 'android',
      last_seen_at: now,
      updated_at: now,
    },
    { onConflict: 'user_id,token' }
  );
  if (error) throw error;
}

export async function unregisterAndroidPushDevice(
  client: SupabaseClient<Database>,
  userId: string
): Promise<void> {
  try {
    const { token } = await WaylinePush.getToken();
    if (!token) return;
    await client.from('push_devices').delete().eq('user_id', userId).eq('token', token);
  } catch {
    // Sign-out must not fail because push-token cleanup is temporarily unavailable.
  }
}

export async function consumeAndroidPushLaunchNotification(): Promise<{
  type?: string;
  conversationId?: string;
  sessionId?: string;
} | null> {
  try {
    return await WaylinePush.getLaunchNotification();
  } catch {
    return null;
  }
}


/** Keep native notification suppression aligned with the conversation actually on screen. */
export async function setActiveAndroidChatConversation(conversationId: string | null): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await WaylinePush.setActiveConversation({ conversationId });
  } catch {
    // Notification state is an enhancement; it must not affect chat navigation.
  }
}

/** Listen for notification taps received while the Android app is already running. */
export async function addAndroidPushNotificationTapListener(
  listener: (payload: { type?: string; conversationId?: string; sessionId?: string }) => void
): Promise<{ remove: () => Promise<void> }> {
  return WaylinePush.addListener('notificationTap', listener);
}
