import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';

export type ChatInvalidationKind = 'message_created' | 'read_updated';

export interface ChatInvalidationEvent {
  kind: ChatInvalidationKind;
  conversationId: string;
  messageId: string | null;
}

export interface UserRealtimeCallbacks {
  onChatInvalidation: (event: ChatInvalidationEvent) => void;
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
  if (kind !== 'message_created' && kind !== 'read_updated') {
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

  void Promise.resolve(client.auth.getSession())
    .then(({ data }) => {
      if (!active) return;
      const accessToken = data.session?.access_token;
      if (accessToken && typeof client.realtime?.setAuth === 'function') {
        void client.realtime.setAuth(accessToken);
      }
      channel.subscribe((status) => {
        if (!active) return;
        if (status === 'SUBSCRIBED') {
          callbacks.onSubscribed?.();
        }
      });
    })
    .catch(() => {
      if (!active) return;
      channel.subscribe((status) => {
        if (!active) return;
        if (status === 'SUBSCRIBED') {
          callbacks.onSubscribed?.();
        }
      });
    });

  return () => {
    active = false;
    void client.removeChannel(channel);
  };
}
