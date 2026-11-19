import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getUserRealtimeTopic,
  parseChatInvalidationPayload,
} from './userRealtimeChannel';

test('getUserRealtimeTopic scopes private channel to authenticated user id', () => {
  assert.equal(getUserRealtimeTopic('user-123'), 'user:user-123');
});

test('parseChatInvalidationPayload extracts invalidation metadata only and rejects malformed payloads', () => {
  assert.deepEqual(
    parseChatInvalidationPayload({
      event: 'chat_invalidation',
      payload: {
        kind: 'message_created',
        conversation_id: 'conv-1',
        message_id: 'msg-1',
        body: 'ignored',
      },
    }),
    {
      kind: 'message_created',
      conversationId: 'conv-1',
      messageId: 'msg-1',
    }
  );

  assert.deepEqual(
    parseChatInvalidationPayload({
      kind: 'read_updated',
      conversation_id: 'conv-2',
    }),
    {
      kind: 'read_updated',
      conversationId: 'conv-2',
      messageId: null,
    }
  );

  assert.equal(parseChatInvalidationPayload(null), null);
  assert.equal(parseChatInvalidationPayload({ kind: 'unknown', conversation_id: 'conv-1' }), null);
  assert.equal(parseChatInvalidationPayload({ kind: 'message_created', conversation_id: '   ' }), null);
});
