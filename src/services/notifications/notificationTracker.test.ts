import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConversationListItem } from '../chat/chatService';
import type { FriendRequestItem } from '../friends/friendsService';
import {
  createNotificationTrackerState,
  hasPendingIncomingFriendRequests,
  hasUnreadIncomingMessages,
  reconcileConversationNotifications,
  reconcileFriendRequestNotifications,
} from './notificationTracker';

function makeConversation(overrides: Partial<ConversationListItem> = {}): ConversationListItem {
  return {
    conversationId: 'conv-1',
    peerUserId: 'friend-1',
    peerUsername: 'alex',
    peerDisplayName: 'Alex',
    isFriend: true,
    lastMessageId: 'msg-1',
    lastMessageBody: 'Hello',
    lastMessageSenderId: 'friend-1',
    lastMessageCreatedAt: '2026-11-20T10:00:00.000Z',
    lastReadAt: null,
    unreadCount: 0,
    createdAt: '2026-11-20T09:59:00.000Z',
    ...overrides,
  };
}

function makeRequest(overrides: Partial<FriendRequestItem> = {}): FriendRequestItem {
  return {
    requestId: 'req-1',
    direction: 'incoming',
    status: 'pending',
    createdAt: '2026-11-20T10:00:00.000Z',
    peerUserId: 'user-2',
    peerUsername: 'sam',
    peerDisplayName: 'Sam',
    ...overrides,
  };
}

test('initial hydration records baseline without playing sounds while accurately exposing indicators', () => {
  const tracker = createNotificationTrackerState();

  const chatOutcome = reconcileConversationNotifications(
    tracker,
    [makeConversation({ lastMessageId: 'msg-old', unreadCount: 2 })],
    {
      currentUserId: 'me',
      activeConversationId: null,
      isConversationVisible: false,
    }
  );
  assert.equal(chatOutcome.hasUnreadChat, true);
  assert.equal(chatOutcome.shouldPlayChatSound, false);
  assert.deepEqual(chatOutcome.triggeredMessageIds, []);

  const friendOutcome = reconcileFriendRequestNotifications(tracker, [
    makeRequest({ requestId: 'req-old', direction: 'incoming', status: 'pending' }),
  ]);
  assert.equal(friendOutcome.hasPendingFriendRequests, true);
  assert.equal(friendOutcome.shouldPlayFriendRequestSound, false);
  assert.deepEqual(friendOutcome.triggeredRequestIds, []);

  // Subsequent reconnect/reload with the same items must not replay sounds.
  const chatReconnect = reconcileConversationNotifications(
    tracker,
    [makeConversation({ lastMessageId: 'msg-old', unreadCount: 2 })],
    {
      currentUserId: 'me',
      activeConversationId: null,
      isConversationVisible: false,
    }
  );
  assert.equal(chatReconnect.shouldPlayChatSound, false);

  const friendReconnect = reconcileFriendRequestNotifications(tracker, [
    makeRequest({ requestId: 'req-old', direction: 'incoming', status: 'pending' }),
  ]);
  assert.equal(friendReconnect.shouldPlayFriendRequestSound, false);
});

test('new incoming unread message triggers dot and sound once, while own message triggers neither', () => {
  const tracker = createNotificationTrackerState();

  reconcileConversationNotifications(tracker, [], {
    currentUserId: 'me',
    activeConversationId: null,
    isConversationVisible: false,
  });

  // Own message sent
  const ownOutcome = reconcileConversationNotifications(
    tracker,
    [
      makeConversation({
        lastMessageId: 'msg-own',
        lastMessageSenderId: 'me',
        unreadCount: 0,
      }),
    ],
    {
      currentUserId: 'me',
      activeConversationId: null,
      isConversationVisible: false,
    }
  );
  assert.equal(ownOutcome.hasUnreadChat, false);
  assert.equal(ownOutcome.shouldPlayChatSound, false);

  // Incoming message from friend
  const incomingOutcome = reconcileConversationNotifications(
    tracker,
    [
      makeConversation({
        lastMessageId: 'msg-friend-1',
        lastMessageSenderId: 'friend-1',
        unreadCount: 1,
      }),
    ],
    {
      currentUserId: 'me',
      activeConversationId: null,
      isConversationVisible: false,
    }
  );
  assert.equal(incomingOutcome.hasUnreadChat, true);
  assert.equal(incomingOutcome.shouldPlayChatSound, true);
  assert.deepEqual(incomingOutcome.triggeredMessageIds, ['msg-friend-1']);

  // Duplicate Realtime invalidation / repeated reconciliation must not replay sound
  const duplicateOutcome = reconcileConversationNotifications(
    tracker,
    [
      makeConversation({
        lastMessageId: 'msg-friend-1',
        lastMessageSenderId: 'friend-1',
        unreadCount: 1,
      }),
    ],
    {
      currentUserId: 'me',
      activeConversationId: null,
      isConversationVisible: false,
    }
  );
  assert.equal(duplicateOutcome.hasUnreadChat, true);
  assert.equal(duplicateOutcome.shouldPlayChatSound, false);
});

test('actively viewing the exact target conversation suppresses chat sound while still sounding for another conversation', () => {
  const tracker = createNotificationTrackerState();

  reconcileConversationNotifications(tracker, [], {
    currentUserId: 'me',
    activeConversationId: 'conv-1',
    isConversationVisible: true,
  });

  const activeConvOutcome = reconcileConversationNotifications(
    tracker,
    [
      makeConversation({
        conversationId: 'conv-1',
        lastMessageId: 'msg-active',
        lastMessageSenderId: 'friend-1',
        unreadCount: 1,
      }),
    ],
    {
      currentUserId: 'me',
      activeConversationId: 'conv-1',
      isConversationVisible: true,
    }
  );
  assert.equal(activeConvOutcome.shouldPlayChatSound, false);

  const otherConvOutcome = reconcileConversationNotifications(
    tracker,
    [
      makeConversation({
        conversationId: 'conv-1',
        lastMessageId: 'msg-active',
        unreadCount: 0,
      }),
      makeConversation({
        conversationId: 'conv-2',
        peerUserId: 'friend-2',
        lastMessageId: 'msg-other',
        lastMessageSenderId: 'friend-2',
        unreadCount: 1,
      }),
    ],
    {
      currentUserId: 'me',
      activeConversationId: 'conv-1',
      isConversationVisible: true,
    }
  );
  assert.equal(otherConvOutcome.shouldPlayChatSound, true);
  assert.deepEqual(otherConvOutcome.triggeredMessageIds, ['msg-other']);
});

test('chat and friends dots stay independent and clear only when their own category reaches zero', () => {
  const conv1Unread = makeConversation({ conversationId: 'conv-1', unreadCount: 2 });
  const conv2Unread = makeConversation({ conversationId: 'conv-2', unreadCount: 1 });
  const conv1Read = makeConversation({ conversationId: 'conv-1', unreadCount: 0 });
  const conv2Read = makeConversation({ conversationId: 'conv-2', unreadCount: 0 });

  assert.equal(hasUnreadIncomingMessages([conv1Unread, conv2Unread]), true);
  // Clearing only one unread conversation keeps Chat dot active.
  assert.equal(hasUnreadIncomingMessages([conv1Read, conv2Unread]), true);
  // Clearing all unread conversations hides Chat dot.
  assert.equal(hasUnreadIncomingMessages([conv1Read, conv2Read]), false);

  const incoming1 = makeRequest({ requestId: 'req-1', direction: 'incoming', status: 'pending' });
  const incoming2 = makeRequest({ requestId: 'req-2', direction: 'incoming', status: 'pending' });
  const outgoing = makeRequest({ requestId: 'req-3', direction: 'outgoing', status: 'pending' });

  // Outgoing requests never activate the Friends dot.
  assert.equal(hasPendingIncomingFriendRequests([outgoing]), false);
  // Multiple incoming requests keep dot until ALL incoming requests are resolved (accepted/declined/canceled).
  assert.equal(hasPendingIncomingFriendRequests([incoming1, incoming2, outgoing]), true);
  assert.equal(hasPendingIncomingFriendRequests([incoming2, outgoing]), true);
  assert.equal(hasPendingIncomingFriendRequests([outgoing]), false);
});

test('new incoming friend request plays sound once, ignores outgoing requests, and account reset re-hydrates safely', () => {
  const tracker = createNotificationTrackerState();

  reconcileFriendRequestNotifications(tracker, []);

  // Outgoing request does not trigger indicator or sound.
  const outgoingOutcome = reconcileFriendRequestNotifications(tracker, [
    makeRequest({ requestId: 'req-out', direction: 'outgoing', status: 'pending' }),
  ]);
  assert.equal(outgoingOutcome.hasPendingFriendRequests, false);
  assert.equal(outgoingOutcome.shouldPlayFriendRequestSound, false);

  // Incoming pending request triggers dot and sound once.
  const incomingOutcome = reconcileFriendRequestNotifications(tracker, [
    makeRequest({ requestId: 'req-out', direction: 'outgoing', status: 'pending' }),
    makeRequest({ requestId: 'req-in-1', direction: 'incoming', status: 'pending' }),
  ]);
  assert.equal(incomingOutcome.hasPendingFriendRequests, true);
  assert.equal(incomingOutcome.shouldPlayFriendRequestSound, true);
  assert.deepEqual(incomingOutcome.triggeredRequestIds, ['req-in-1']);

  // Duplicate reconciliation does not replay sound.
  const duplicateOutcome = reconcileFriendRequestNotifications(tracker, [
    makeRequest({ requestId: 'req-in-1', direction: 'incoming', status: 'pending' }),
  ]);
  assert.equal(duplicateOutcome.hasPendingFriendRequests, true);
  assert.equal(duplicateOutcome.shouldPlayFriendRequestSound, false);

  // Account switch / logout creates fresh tracker state so next account's initial load does not play sounds.
  const nextAccountTracker = createNotificationTrackerState();
  const nextAccountInitial = reconcileFriendRequestNotifications(nextAccountTracker, [
    makeRequest({ requestId: 'req-other-user', direction: 'incoming', status: 'pending' }),
  ]);
  assert.equal(nextAccountInitial.hasPendingFriendRequests, true);
  assert.equal(nextAccountInitial.shouldPlayFriendRequestSound, false);
});


test('muted conversations keep the unread indicator but suppress chat sounds', () => {
  const tracker = createNotificationTrackerState();
  reconcileConversationNotifications(tracker, [], {
    currentUserId: 'me',
    activeConversationId: null,
    isConversationVisible: false,
  });

  const outcome = reconcileConversationNotifications(
    tracker,
    [makeConversation({
      lastMessageId: 'muted-message',
      lastMessageSenderId: 'friend-1',
      unreadCount: 1,
      mutedUntil: '2099-12-31T23:59:59.000Z',
    })],
    {
      currentUserId: 'me',
      activeConversationId: null,
      isConversationVisible: false,
    }
  );

  assert.equal(outcome.hasUnreadChat, true);
  assert.equal(outcome.shouldPlayChatSound, false);
  assert.deepEqual(outcome.triggeredMessageIds, []);
});
