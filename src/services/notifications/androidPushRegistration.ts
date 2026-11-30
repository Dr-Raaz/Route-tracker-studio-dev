import { registerPlugin } from '@capacitor/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';

interface WaylinePushPlugin {
  requestPermission(): Promise<{ granted: boolean }>;
  getToken(): Promise<{ token: string }>;
  getLaunchNotification(): Promise<{ type?: string; conversationId?: string; sessionId?: string }>;
}

const WaylinePush = registerPlugin<WaylinePushPlugin>('WaylinePush');

export async function registerAndroidPushDevice(
  client: SupabaseClient<Database>,
  userId: string
): Promise<void> {
  const permission = await WaylinePush.requestPermission();
  if (!permission.granted) return;

  const { token } = await WaylinePush.getToken();
  if (!token?.trim()) throw new Error('Firebase returned an empty push token.');

  const { error } = await client.from('push_devices').upsert(
    {
      user_id: userId,
      token,
      platform: 'android',
      last_seen_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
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
