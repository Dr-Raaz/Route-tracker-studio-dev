import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthState } from '../../services/auth/authState';
import type { LocationShareSession } from '../../services/locationSharing/locationSharingService';
import {
  getActiveLocationShareSessionByPeer,
  getChatAccessState,
  getConversationLocationShareViewState,
  getStartableFriends,
  selectConversationLocationShareSession,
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

function makeShareSession(overrides: Partial<LocationShareSession> = {}): LocationShareSession {
  return {
    sessionId: 'sess-1',
    peerUserId: 'u2',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    isFriend: true,
    requesterId: 'user-1',
    recipientId: 'u2',
    status: 'pending',
    requestedAt: '2026-11-19T10:00:00.000Z',
    acceptedAt: null,
    expiresAt: '2026-11-19T10:10:00.000Z',
    endedAt: null,
    endedBy: null,
    canAccept: false,
    canDecline: false,
    isActive: false,
    ...overrides,
  };
}

test('sortConversationsForList pins only active non-expired friend sessions and ignores pending/ended/expired/declined/canceled', () => {
  const nowMs = Date.parse('2026-11-19T10:05:00.000Z');
  const conversations = [
    {
      conversationId: 'c-newer-msg',
      peerUserId: 'u3',
      peerUsername: 'charlie',
      peerDisplayName: 'Charlie',
      isFriend: true,
      lastMessageId: 'm2',
      lastMessageSenderId: 'u3',
      lastMessageBody: 'Latest chat',
      lastMessageCreatedAt: '2026-11-19T10:04:00.000Z',
      lastReadAt: null,
      unreadCount: 2,
      createdAt: '2026-11-19T09:00:00.000Z',
    },
    {
      conversationId: 'c-active-older-msg',
      peerUserId: 'u2',
      peerUsername: 'bob',
      peerDisplayName: 'Bob',
      isFriend: true,
      lastMessageId: 'm1',
      lastMessageSenderId: 'u2',
      lastMessageBody: 'Older chat',
      lastMessageCreatedAt: '2026-11-19T09:30:00.000Z',
      lastReadAt: null,
      unreadCount: 0,
      createdAt: '2026-11-19T09:00:00.000Z',
    },
    {
      conversationId: 'c-pending',
      peerUserId: 'u4',
      peerUsername: 'dana',
      peerDisplayName: 'Dana',
      isFriend: true,
      lastMessageId: null,
      lastMessageSenderId: null,
      lastMessageBody: null,
      lastMessageCreatedAt: null,
      lastReadAt: null,
      unreadCount: 0,
      createdAt: '2026-11-19T09:10:00.000Z',
    },
  ];

  const activeSession = makeShareSession({
    sessionId: 's-active',
    peerUserId: 'u2',
    status: 'active',
    acceptedAt: '2026-11-19T10:01:00.000Z',
    expiresAt: '2026-11-19T11:01:00.000Z',
    isActive: true,
  });

  const nonPinningSessions: LocationShareSession[] = [
    activeSession,
    makeShareSession({
      sessionId: 's-pending',
      peerUserId: 'u4',
      status: 'pending',
      isActive: false,
    }),
    makeShareSession({
      sessionId: 's-expired',
      peerUserId: 'u3',
      status: 'active',
      acceptedAt: '2026-11-19T09:00:00.000Z',
      expiresAt: '2026-11-19T10:00:00.000Z',
      isActive: true,
    }),
  ];

  const activeMap = getActiveLocationShareSessionByPeer(nonPinningSessions, nowMs);
  assert.deepEqual(Array.from(activeMap.keys()), ['u2']);

  const pinnedOrder = sortConversationsForList(conversations, { activeSessionsByPeer: activeMap });
  assert.deepEqual(
    pinnedOrder.map((c) => c.conversationId),
    ['c-active-older-msg', 'c-newer-msg', 'c-pending']
  );

  // When ended, declined, canceled, or past expiresAt, nothing is pinned and normal ordering applies.
  for (const status of ['ended', 'expired', 'declined', 'canceled'] as const) {
    const mapAfterClose = getActiveLocationShareSessionByPeer(
      [
        makeShareSession({
          peerUserId: 'u2',
          status,
          isActive: false,
        }),
      ],
      nowMs
    );
    assert.equal(mapAfterClose.size, 0);
    const normalOrder = sortConversationsForList(conversations, {
      activeSessionsByPeer: mapAfterClose,
    });
    assert.deepEqual(
      normalOrder.map((c) => c.conversationId),
      ['c-newer-msg', 'c-active-older-msg', 'c-pending']
    );
  }
});

test('getConversationLocationShareViewState grants accept/decline strictly to designated recipient', () => {
  const nowMs = Date.parse('2026-11-19T10:05:00.000Z');
  const pendingFromAliceToBob = makeShareSession({
    sessionId: 'sess-pending',
    peerUserId: 'user-bob',
    requesterId: 'user-alice',
    recipientId: 'user-bob',
    status: 'pending',
    expiresAt: '2026-11-19T10:15:00.000Z',
    canAccept: true,
    canDecline: true,
  });

  const requesterView = getConversationLocationShareViewState(
    pendingFromAliceToBob,
    'user-alice',
    true,
    nowMs
  );
  assert.equal(requesterView.kind, 'pending_outgoing');
  assert.equal(requesterView.canRequest, false);

  const recipientView = getConversationLocationShareViewState(
    pendingFromAliceToBob,
    'user-bob',
    true,
    nowMs
  );
  assert.equal(recipientView.kind, 'pending_incoming');
  if (recipientView.kind === 'pending_incoming') {
    assert.equal(recipientView.canAccept, true);
    assert.equal(recipientView.canDecline, true);
    assert.equal(recipientView.requesterName, 'Bob');
  }

  const selected = selectConversationLocationShareSession(
    [
      makeShareSession({
        sessionId: 's-old',
        peerUserId: 'u2',
        status: 'declined',
        requestedAt: '2026-11-19T09:00:00.000Z',
      }),
      makeShareSession({
        sessionId: 's-new',
        peerUserId: 'u2',
        status: 'pending',
        requestedAt: '2026-11-19T10:00:00.000Z',
        expiresAt: '2026-11-19T10:15:00.000Z',
      }),
    ],
    'u2',
    nowMs
  );
  assert.equal(selected?.sessionId, 's-new');
});
