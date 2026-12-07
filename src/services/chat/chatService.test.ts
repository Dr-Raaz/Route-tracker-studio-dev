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

test('listConversations and listMessages map voice metadata cleanly', async () => {
  const client = {
    rpc: async (fn: string) => {
      if (fn === 'list_conversations_v2') {
        return {
          data: [
            {
              conversation_id: 'conv-1',
              peer_user_id: 'user-2',
              peer_username: 'bob',
              peer_display_name: 'Bob',
              is_friend: true,
              last_message_id: 'vm-1',
              last_message_sender_id: 'user-2',
              last_message_body: 'Voice message',
              last_message_created_at: '2026-12-07T10:00:00.000Z',
              last_read_at: null,
              unread_count: 1,
              created_at: '2026-12-07T09:00:00.000Z',
              last_message_type: 'voice',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'list_messages_v2') {
        return {
          data: [
            {
              id: 'vm-1',
              conversation_id: 'conv-1',
              sender_id: 'user-2',
              body: 'Voice message',
              created_at: '2026-12-07T10:00:00.000Z',
              reply_to_message_id: null,
              reply_body: null,
              reply_sender_id: null,
              delivery_state: null,
              message_type: 'voice',
              media_path: 'conv-1/user-2/11111111-1111-4111-8111-111111111111.m4a',
              media_mime_type: 'audio/mp4',
              media_duration_ms: 4200,
              media_size_bytes: 18500,
              media_waveform: [0.2, 0.7, 0.4],
            },
          ],
          error: null,
          status: 200,
        };
      }
      throw new Error(`Unexpected RPC ${fn}`);
    },
  } as unknown as SupabaseClient<Database>;

  const convs = await listConversations(client);
  assert.equal(convs[0].lastMessageType, 'voice');

  const page = await listMessages(client, 'conv-1');
  assert.equal(page.messages[0].messageType, 'voice');
  assert.equal(page.messages[0].mediaDurationMs, 4200);
  assert.deepEqual(page.messages[0].mediaWaveform, [0.2, 0.7, 0.4]);
});

test('uploadAndSendVoiceMessage uploads to private storage, commits RPC, and reuses mediaPath on retry', async () => {
  const { uploadAndSendVoiceMessage, resolveVoicePlaybackUrl } = await import('./voiceMessageService');
  const { VoiceSignedUrlCache } = await import('./voiceAudioLogic');

  const validWebmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04]);
  const recording = {
    recordingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    blob: new Blob([validWebmBytes], { type: 'audio/webm' }),
    mimeType: 'audio/webm' as const,
    extension: 'webm' as const,
    durationMs: 3200,
    sizeBytes: validWebmBytes.byteLength,
    waveform: [0.25, 0.65, 0.9],
  };

  let uploadCalls = 0;
  let rpcAttempts = 0;
  let signedUrlCalls = 0;
  const uploadedPaths: string[] = [];

  const mockClient = {
    storage: {
      from: (bucket: string) => {
        assert.equal(bucket, 'chat-voice-messages');
        return {
          upload: async (path: string) => {
            uploadCalls += 1;
            uploadedPaths.push(path);
            if (uploadCalls === 2) {
              return { data: null, error: { statusCode: '409', message: 'The resource already exists' } };
            }
            return { data: { path }, error: null };
          },
          createSignedUrl: async (path: string, ttl: number) => {
            signedUrlCalls += 1;
            assert.equal(ttl, 120);
            return { data: { signedUrl: `https://storage.local/signed/${path}?v=${signedUrlCalls}` }, error: null };
          },
          remove: async () => ({ data: [], error: null }),
        };
      },
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      assert.equal(fn, 'send_voice_message');
      rpcAttempts += 1;
      if (rpcAttempts === 1) {
        return { data: null, error: { code: '500', message: 'temporary outage' }, status: 500 };
      }
      return {
        data: [
          {
            id: 'voice-msg-1',
            conversation_id: args.p_conversation_id,
            sender_id: 'user-1',
            body: 'Voice message',
            created_at: '2026-12-07T10:05:00.000Z',
            reply_to_message_id: null,
            reply_body: null,
            reply_sender_id: null,
            message_type: 'voice',
            media_path: args.p_media_path,
            media_mime_type: args.p_media_mime_type,
            media_duration_ms: args.p_media_duration_ms,
            media_size_bytes: args.p_media_size_bytes,
            media_waveform: args.p_media_waveform,
          },
        ],
        error: null,
        status: 200,
      };
    },
  } as unknown as SupabaseClient<Database>;

  let capturedMediaPath: string | undefined;
  try {
    await uploadAndSendVoiceMessage({
      client: mockClient,
      conversationId: 'conv-1',
      senderId: 'user-1',
      recording,
    });
    assert.fail('Expected initial RPC failure to reject');
  } catch (err) {
    capturedMediaPath = (err as { mediaPath?: string }).mediaPath;
  }

  assert.equal(capturedMediaPath, 'conv-1/user-1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webm');

  const progressValues: number[] = [];
  const retryResult = await uploadAndSendVoiceMessage({
    client: mockClient,
    conversationId: 'conv-1',
    senderId: 'user-1',
    recording,
    existingMediaPath: capturedMediaPath,
    onProgress: (pct) => progressValues.push(pct),
  });

  assert.equal(retryResult.mediaPath, capturedMediaPath);
  assert.equal(retryResult.message.messageType, 'voice');
  assert.equal(retryResult.message.body, 'Voice message');
  assert.deepEqual(uploadedPaths, [capturedMediaPath, capturedMediaPath]);
  assert.equal(progressValues[progressValues.length - 1], 100);

  const cache = new VoiceSignedUrlCache();
  const url1 = await resolveVoicePlaybackUrl({ client: mockClient, mediaPath: capturedMediaPath!, cache });
  const url2 = await resolveVoicePlaybackUrl({ client: mockClient, mediaPath: capturedMediaPath!, cache });
  assert.equal(url1, url2);
  assert.equal(signedUrlCalls, 1);

  const refreshed = await resolveVoicePlaybackUrl({
    client: mockClient,
    mediaPath: capturedMediaPath!,
    cache,
    forceRefresh: true,
  });
  assert.notEqual(refreshed, url1);
  assert.equal(signedUrlCalls, 2);
});
