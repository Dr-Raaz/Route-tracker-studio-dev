import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthState } from '../../services/auth/authState';
import {
  getChatAccessState,
  getStartableFriends,
  sortConversationsForList,
} from './chatViewModel';

const completedProfile = {
  user_id: 'user-1',
  username: 'alice_trail',
  display_name: 'Alice',
  created_at: '2026-11-19T00:00:00.000Z',
  updated_at: '2026-11-19T00:00:00.000Z',
};

test('getChatAccessState reflects auth loading, signed-out, profile-setup, config error, and ready', () => {
  assert.equal(
    getChatAccessState({ phase: 'loading', userId: null, email: null, profile: null, error: null }).kind,
    'loading'
  );
  assert.equal(
    getChatAccessState({ phase: 'signed-out', userId: null, email: null, profile: null, error: null }).kind,
    'signed-out'
  );
  assert.equal(
    getChatAccessState({
      phase: 'profile-setup',
      userId: 'user-1',
      email: 'a@example.com',
      profile: null,
      error: null,
    }).kind,
    'profile-incomplete'
  );
  assert.equal(
    getChatAccessState({
      phase: 'configuration-error',
      userId: null,
      email: null,
      profile: null,
      error: 'Missing config',
    }).kind,
    'configuration-error'
  );

  const authReady: AuthState = {
    phase: 'authenticated',
    userId: 'user-1',
    email: 'a@example.com',
    profile: completedProfile,
    error: null,
  };
  assert.equal(getChatAccessState(authReady).kind, 'ready');
});

test('sortConversationsForList orders newest activity first and getStartableFriends excludes existing threads', () => {
  const conversations = [
    {
      conversationId: 'c1',
      peerUserId: 'u2',
      peerUsername: 'bob',
      peerDisplayName: 'Bob',
      isFriend: true,
      lastMessageId: null,
      lastMessageSenderId: null,
      lastMessageBody: null,
      lastMessageCreatedAt: null,
      lastReadAt: null,
      unreadCount: 0,
      createdAt: '2026-11-19T00:00:00.000Z',
    },
    {
      conversationId: 'c2',
      peerUserId: 'u3',
      peerUsername: 'charlie',
      peerDisplayName: 'Charlie',
      isFriend: true,
      lastMessageId: 'm1',
      lastMessageSenderId: 'u3',
      lastMessageBody: 'Hey',
      lastMessageCreatedAt: '2026-11-19T00:05:00.000Z',
      lastReadAt: null,
      unreadCount: 1,
      createdAt: '2026-11-18T00:00:00.000Z',
    },
  ];

  const sorted = sortConversationsForList(conversations);
  assert.deepEqual(
    sorted.map((c) => c.conversationId),
    ['c2', 'c1']
  );

  const startable = getStartableFriends(
    [
      {
        friendshipId: 'f1',
        friendUserId: 'u2',
        username: 'bob',
        displayName: 'Bob',
        createdAt: '2026-11-18T00:00:00.000Z',
      },
      {
        friendshipId: 'f2',
        friendUserId: 'u4',
        username: 'dana',
        displayName: 'Dana',
        createdAt: '2026-11-18T00:00:00.000Z',
      },
    ],
    conversations
  );

  assert.deepEqual(
    startable.map((f) => f.friendUserId),
    ['u4']
  );
});
