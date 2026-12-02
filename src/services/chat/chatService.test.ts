import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthState } from '../auth/authState';
import type { Database } from '../supabase/database.types';
import {
  canUseChat,
  getNextMessageCursor,
  getOrCreateConversation,
  listConversations,
  listMessages,
  markConversationRead,
  markMessageDelivered,
  mergeMessagesChronologically,
  MESSAGE_MAX_LENGTH,
  sendMessage,
  toUserFacingChatError,
  UserFacingChatError,
  validateMessageBody,
} from './chatService';

test('canUseChat requires authenticated phase with userId and completed profile', () => {
  const profile = {
    user_id: 'user-1',
    username: 'alice_trail',
    display_name: 'Alice',
    created_at: '2026-11-19T00:00:00.000Z',
    updated_at: '2026-11-19T00:00:00.000Z',
  };

  assert.equal(canUseChat({ phase: 'loading', userId: null, email: null, profile: null, error: null }), false);
  assert.equal(canUseChat({ phase: 'signed-out', userId: null, email: null, profile: null, error: null }), false);
  assert.equal(
    canUseChat({ phase: 'profile-setup', userId: 'user-1', email: 'a@example.com', profile: null, error: null }),
    false
  );
  assert.equal(
    canUseChat({ phase: 'authenticated', userId: 'user-1', email: 'a@example.com', profile, error: null }),
    true
  );
});

test('validateMessageBody trims outer whitespace and enforces non-empty and max length limits', () => {
  assert.equal(validateMessageBody('   \n\t  ').valid, false);
  assert.deepEqual(validateMessageBody('  Hello\nWorld  '), {
    valid: true,
    normalized: 'Hello\nWorld',
  });
  assert.equal(validateMessageBody('a'.repeat(MESSAGE_MAX_LENGTH)).valid, true);
  assert.equal(validateMessageBody('a'.repeat(MESSAGE_MAX_LENGTH + 1)).valid, false);
});

test('toUserFacingChatError hides raw server details and maps known error codes', () => {
  assert.equal(
    toUserFacingChatError(new UserFacingChatError('Safe custom error')),
    'Safe custom error'
  );
  assert.match(
    toUserFacingChatError({ code: '42501', message: 'secret rls policy' }),
    /active friends/
  );
  assert.doesNotMatch(
    toUserFacingChatError({ code: '42501', message: 'secret rls policy' }),
    /secret rls policy/
  );
  assert.match(
    toUserFacingChatError({ code: 'PGRST202', message: 'missing fn' }),
    /Chat service setup is incomplete/
  );
  assert.match(
    toUserFacingChatError(new TypeError('Failed to fetch')),
    /Could not reach the chat service/
  );
});

test('mergeMessagesChronologically dedupes by id and orders ascending by (createdAt, id)', () => {
  const merged = mergeMessagesChronologically(
    [
      { id: 'msg-b', conversationId: 'c1', senderId: 'u1', body: 'second tie', createdAt: '2026-11-19T00:05:00.000Z' },
      { id: 'msg-c', conversationId: 'c1', senderId: 'u2', body: 'latest', createdAt: '2026-11-19T00:06:00.000Z' },
    ],
    [
      { id: 'msg-a', conversationId: 'c1', senderId: 'u1', body: 'first tie', createdAt: '2026-11-19T00:05:00.000Z' },
      { id: 'msg-b', conversationId: 'c1', senderId: 'u1', body: 'second tie', createdAt: '2026-11-19T00:05:00.000Z' },
    ]
  );

  assert.deepEqual(
    merged.map((m) => m.id),
    ['msg-a', 'msg-b', 'msg-c']
  );
  assert.deepEqual(getNextMessageCursor(merged), {
    beforeCreatedAt: '2026-11-19T00:05:00.000Z',
    beforeId: 'msg-a',
  });
});

test('listMessages handles (created_at, id) keyset pagination and detects hasMore via limit+1', async () => {
  const calls: Array<{ fn: string; args: unknown }> = [];
  const client = {
    rpc: async (fn: string, args: unknown) => {
      calls.push({ fn, args });
      return {
        data: [
          {
            id: 'm3',
            conversation_id: 'conv-1',
            sender_id: 'u1',
            body: 'three',
            created_at: '2026-11-19T00:03:00.000Z',
          },
          {
            id: 'm2',
            conversation_id: 'conv-1',
            sender_id: 'u2',
            body: 'two',
            created_at: '2026-11-19T00:02:00.000Z',
          },
          {
            id: 'm1',
            conversation_id: 'conv-1',
            sender_id: 'u1',
            body: 'one',
            created_at: '2026-11-19T00:01:00.000Z',
          },
        ],
        error: null,
        status: 200,
      };
    },
  } as unknown as SupabaseClient<Database>;

  const page = await listMessages(client, 'conv-1', null, 2);
  assert.deepEqual(calls[0], {
    fn: 'list_messages_v2',
    args: {
      p_conversation_id: 'conv-1',
      p_before_created_at: null,
      p_before_id: null,
      p_limit: 3,
    },
  });
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.messages.map((m) => m.id), ['m2', 'm3']);
  assert.deepEqual(page.nextCursor, {
    beforeCreatedAt: '2026-11-19T00:02:00.000Z',
    beforeId: 'm2',
  });
});

test('listConversations, getOrCreateConversation, sendMessage, and markConversationRead map RPC responses safely', async () => {
  const client = {
    rpc: async (fn: string, args?: unknown) => {
      if (fn === 'get_or_create_conversation') {
        assert.deepEqual(args, { target_user_id: 'user-2' });
        return {
          data: [
            {
              conversation_id: 'conv-1',
              peer_user_id: 'user-2',
              peer_username: 'bob_ridge',
              peer_display_name: 'Bob',
              is_friend: true,
              created_at: '2026-11-19T00:00:00.000Z',
              last_message_at: null,
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'list_conversations_v2') {
        return {
          data: [
            {
              conversation_id: 'conv-1',
              peer_user_id: 'user-2',
              peer_username: 'bob_ridge',
              peer_display_name: 'Bob',
              is_friend: true,
              last_message_id: 'm1',
              last_message_sender_id: 'user-1',
              last_message_body: 'Hello Bob',
              last_message_created_at: '2026-11-19T00:01:00.000Z',
              last_read_at: '2026-11-19T00:01:00.000Z',
              unread_count: 0,
              created_at: '2026-11-19T00:00:00.000Z',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'send_message_v2') {
        assert.deepEqual(args, { p_conversation_id: 'conv-1', p_body: 'Hello Bob', p_reply_to_message_id: null });
        return {
          data: [
            {
              id: 'm1',
              conversation_id: 'conv-1',
              sender_id: 'user-1',
              body: 'Hello Bob',
              created_at: '2026-11-19T00:01:00.000Z',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'mark_conversation_read') {
        assert.deepEqual(args, { p_conversation_id: 'conv-1' });
        return { data: '2026-11-19T00:02:00.000Z', error: null, status: 200 };
      }
      throw new Error(`Unexpected RPC ${fn}`);
    },
  } as unknown as SupabaseClient<Database>;

  const conv = await getOrCreateConversation(client, 'user-2');
  assert.equal(conv.conversationId, 'conv-1');

  const sent = await sendMessage(client, 'conv-1', '  Hello Bob  ');
  assert.equal(sent.body, 'Hello Bob');

  const convs = await listConversations(client);
  assert.equal(convs.length, 1);
  assert.equal(convs[0].lastMessageBody, 'Hello Bob');

  const readAt = await markConversationRead(client, 'conv-1');
  assert.equal(readAt, '2026-11-19T00:02:00.000Z');
});


test('markMessageDelivered acknowledges a message through the server RPC', async () => {
  const calls: Array<{ fn: string; args: unknown }> = [];
  const client = {
    rpc: async (fn: string, args: unknown) => {
      calls.push({ fn, args });
      return { data: '2026-12-03T10:00:00.000Z', error: null, status: 200 };
    },
  } as unknown as SupabaseClient<Database>;

  await markMessageDelivered(client, 'conv-1', 'message-9');
  assert.deepEqual(calls, [{
    fn: 'mark_conversation_delivered',
    args: { p_conversation_id: 'conv-1', p_message_id: 'message-9' },
  }]);
});
