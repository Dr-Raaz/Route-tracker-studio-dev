import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AuthState } from '../../services/auth/authState';
import type { ConversationListItem } from '../../services/chat/chatService';
import type { LocationShareSession } from '../../services/locationSharing/locationSharingService';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { DEFAULT_SETTINGS } from '../../types/settings';
import { MyProfileScreen } from '../profile/MyProfileScreen';
import { ChatScreen } from './ChatScreen';
import { ConversationScreen } from './ConversationScreen';

const futureIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();

const readyAuth: AuthState = {
  phase: 'authenticated',
  userId: 'user-alice',
  email: 'alice@example.test',
  profile: {
    user_id: 'user-alice',
    username: 'alice',
    display_name: 'Alice',
    created_at: '2026-11-19T00:00:00.000Z',
    updated_at: '2026-11-19T00:00:00.000Z',
  },
  error: null,
};

function makeConversation(overrides: Partial<ConversationListItem> = {}): ConversationListItem {
  return {
    conversationId: 'conv-1',
    peerUserId: 'user-bob',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    isFriend: true,
    lastMessageId: 'msg-1',
    lastMessageSenderId: 'user-bob',
    lastMessageBody: 'Hey',
    lastMessageCreatedAt: '2026-11-19T10:00:00.000Z',
    lastReadAt: null,
    unreadCount: 0,
    createdAt: '2026-11-19T09:00:00.000Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<LocationShareSession> = {}): LocationShareSession {
  return {
    sessionId: 'sess-1',
    peerUserId: 'user-bob',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    isFriend: true,
    requesterId: 'user-alice',
    recipientId: 'user-bob',
    status: 'pending',
    requestedAt: '2026-11-19T10:00:00.000Z',
    acceptedAt: null,
    expiresAt: futureIso,
    endedAt: null,
    endedBy: null,
    canAccept: false,
    canDecline: false,
    isActive: false,
    ...overrides,
  };
}

test('ConversationScreen shows location-share button only for active-friend conversation and restricts Accept/Decline to recipient', () => {
  const friendConv = makeConversation();

  // Requester sees pending status and NO Accept/Decline buttons
  const requesterHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: friendConv,
      currentUserId: 'user-alice',
      locationShareSession: makeSession({
        requesterId: 'user-alice',
        recipientId: 'user-bob',
        status: 'pending',
      }),
      onSendMessage: async () => true,
      onRequestLocationShare: async () => null,
      onAcceptLocationShare: async () => null,
      onDeclineLocationShare: async () => null,
    })
  );
  assert.ok(requesterHtml.includes('data-testid="location-share-trigger-btn"'));
  assert.ok(requesterHtml.includes('data-testid="location-share-pending-card"'));
  assert.ok(!requesterHtml.includes('data-testid="location-share-accept-btn"'));
  assert.ok(!requesterHtml.includes('data-testid="location-share-decline-btn"'));

  // Designated recipient sees requester name, explanation, Accept and Decline buttons
  const recipientHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: friendConv,
      currentUserId: 'user-bob',
      locationShareSession: makeSession({
        peerUserId: 'user-alice',
        peerUsername: 'alice',
        peerDisplayName: 'Alice',
        requesterId: 'user-alice',
        recipientId: 'user-bob',
        status: 'pending',
        canAccept: true,
        canDecline: true,
      }),
      onSendMessage: async () => true,
      onAcceptLocationShare: async () => null,
      onDeclineLocationShare: async () => null,
    })
  );
  assert.ok(recipientHtml.includes('data-testid="location-share-incoming-card"'));
  assert.ok(recipientHtml.includes('Alice'));
  assert.ok(recipientHtml.includes('requesting to share live location'));
  assert.ok(recipientHtml.includes('data-testid="location-share-accept-btn"'));
  assert.ok(recipientHtml.includes('data-testid="location-share-decline-btn"'));

  // Active and declined statuses render for both users without maps/coordinates
  const activeHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: friendConv,
      currentUserId: 'user-alice',
      locationShareSession: makeSession({
        status: 'active',
        acceptedAt: '2026-11-19T10:01:00.000Z',
        isActive: true,
      }),
    })
  );
  assert.ok(activeHtml.includes('data-testid="location-share-active-card"'));
  assert.ok(activeHtml.includes('Live location sharing active'));

  const declinedHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: friendConv,
      currentUserId: 'user-alice',
      locationShareSession: makeSession({
        status: 'declined',
        endedAt: '2026-11-19T10:02:00.000Z',
        endedBy: 'user-bob',
      }),
    })
  );
  assert.ok(declinedHtml.includes('data-testid="location-share-declined-card"'));
  assert.ok(declinedHtml.includes('declined the location-sharing request'));

  // Non-friend conversation hides location-sharing button
  const unfriendedHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: makeConversation({ isFriend: false }),
      currentUserId: 'user-alice',
    })
  );
  assert.ok(!unfriendedHtml.includes('data-testid="location-share-trigger-btn"'));
});

test('ChatScreen pins active conversations, shows animated indicator only while active, and preserves unread badges', () => {
  const convOlderActive = makeConversation({
    conversationId: 'conv-bob',
    peerUserId: 'user-bob',
    peerUsername: 'bob',
    peerDisplayName: 'Bob',
    lastMessageCreatedAt: '2026-11-19T09:00:00.000Z',
    unreadCount: 0,
  });
  const convNewerOrdinary = makeConversation({
    conversationId: 'conv-carol',
    peerUserId: 'user-carol',
    peerUsername: 'carol',
    peerDisplayName: 'Carol',
    lastMessageCreatedAt: '2026-11-19T10:00:00.000Z',
    unreadCount: 3,
  });
  const convPending = makeConversation({
    conversationId: 'conv-dana',
    peerUserId: 'user-dana',
    peerUsername: 'dana',
    peerDisplayName: 'Dana',
    lastMessageCreatedAt: '2026-11-19T09:30:00.000Z',
    unreadCount: 0,
  });

  const activeHtml = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: readyAuth,
      conversations: [convNewerOrdinary, convPending, convOlderActive],
      friends: [],
      selectedConversationId: null,
      selectedConversation: null,
      messages: [],
      hasMoreMessages: false,
      isLoadingConversations: false,
      isLoadingMessages: false,
      isLoadingOlder: false,
      isSending: false,
      isOpeningConversation: false,
      error: null,
      locationShareSessions: [
        makeSession({
          sessionId: 'sess-active-bob',
          peerUserId: 'user-bob',
          status: 'active',
          acceptedAt: '2026-11-19T10:01:00.000Z',
          isActive: true,
        }),
        makeSession({
          sessionId: 'sess-pending-dana',
          peerUserId: 'user-dana',
          status: 'pending',
          isActive: false,
        }),
      ],
      onSelectConversation: async () => undefined,
      onOpenConversationWithFriend: async () => null,
      onLoadOlderMessages: async () => undefined,
      onSendMessage: async () => true,
      onDeleteMessage: async () => true,
      onDeleteConversation: async () => true,
      onSetConversationMute: async () => true,
      onRemoveFriend: async () => true,
      onOpenConversation: () => undefined,
    })
  );

  // Bob (active) is pinned before Carol (newer ordinary) and Dana (pending)
  const bobPos = activeHtml.indexOf('data-testid="conversation-row-conv-bob"');
  const carolPos = activeHtml.indexOf('data-testid="conversation-row-conv-carol"');
  const danaPos = activeHtml.indexOf('data-testid="conversation-row-conv-dana"');
  assert.ok(bobPos !== -1 && carolPos !== -1 && danaPos !== -1);
  assert.ok(bobPos < carolPos && carolPos < danaPos);

  // Only one animated active-location indicator exists, and unread badge is preserved
  const indicatorMatches = activeHtml.match(/data-testid="conversation-active-location-indicator"/g);
  assert.equal(indicatorMatches?.length, 1);
  assert.ok(activeHtml.includes('animate-pulse'));
  assert.ok(activeHtml.includes('data-testid="conversation-unread-badge"'));

  // When session is ended or expired, no conversation is pinned and no active indicator renders
  const closedHtml = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: readyAuth,
      conversations: [convNewerOrdinary, convPending, convOlderActive],
      friends: [],
      selectedConversationId: null,
      selectedConversation: null,
      messages: [],
      hasMoreMessages: false,
      isLoadingConversations: false,
      isLoadingMessages: false,
      isLoadingOlder: false,
      isSending: false,
      isOpeningConversation: false,
      error: null,
      locationShareSessions: [
        makeSession({
          sessionId: 'sess-ended-bob',
          peerUserId: 'user-bob',
          status: 'ended',
          isActive: false,
        }),
      ],
      onSelectConversation: async () => undefined,
      onOpenConversationWithFriend: async () => null,
      onLoadOlderMessages: async () => undefined,
      onSendMessage: async () => true,
      onDeleteMessage: async () => true,
      onDeleteConversation: async () => true,
      onSetConversationMute: async () => true,
      onRemoveFriend: async () => true,
      onOpenConversation: () => undefined,
    })
  );

  assert.ok(!closedHtml.includes('data-testid="conversation-active-location-indicator"'));
  assert.ok(
    closedHtml.indexOf('data-testid="conversation-row-conv-carol"') <
      closedHtml.indexOf('data-testid="conversation-row-conv-bob"')
  );
});

test('ConfirmDialog renders accessible modal markup only when open', () => {
  const closedMarkup = renderToStaticMarkup(
    React.createElement(ConfirmDialog, {
      open: false,
      title: 'Delete message?',
      description: 'Confirm deletion.',
      confirmLabel: 'Delete',
      onConfirm: () => undefined,
      onCancel: () => undefined,
    })
  );
  assert.equal(closedMarkup, '');

  const openMarkup = renderToStaticMarkup(
    React.createElement(ConfirmDialog, {
      open: true,
      title: 'Delete message for both?',
      description: 'Permanently delete this message for both accounts?',
      confirmLabel: 'Delete for both',
      destructive: true,
      onConfirm: () => undefined,
      onCancel: () => undefined,
    })
  );
  assert.ok(openMarkup.includes('role="dialog"'));
  assert.ok(openMarkup.includes('aria-modal="true"'));
  assert.ok(openMarkup.includes('Delete message for both?'));
  assert.ok(openMarkup.includes('Delete for both'));
  assert.ok(openMarkup.includes('Cancel'));
});

test('MyProfileScreen reflects opt-in friend location sharing truthfully instead of outdated unavailable copy', () => {
  const profileMarkup = renderToStaticMarkup(
    React.createElement(MyProfileScreen, {
      settings: { ...DEFAULT_SETTINGS, unit: 'km', theme: 'light', devTestMode: false, muteNotificationSounds: false },
      journeyCount: 2,
      tracking: {
        phase: 'idle',
        permissionStatus: 'granted',
        activeJourneyId: null,
        activeJourneyName: null,
        source: 'gps',
        startedAt: null,
        elapsedMs: 0,
        distanceMeters: 0,
        currentSpeedMps: null,
        averageSpeedMps: null,
        latestSample: null,
        rawSamples: [],
        filteredPoints: [],
        error: null,
        persistenceError: null,
        persistedSampleCount: 0,
        finalizationPending: false,
        isSignalLost: false,
        isTestMode: false,
      },
      persistenceError: null,
      auth: readyAuth,
      authBusy: false,
      onUpdateSettings: () => undefined,
      onImportGpxFile: async () => undefined,
      onClearAllData: async () => undefined,
      onSendOtp: async () => true,
      onVerifyOtp: async () => true,
      onSaveProfile: async () => true,
      onSignOut: async () => true,
      onRetryProfileLoad: async () => true,
    })
  );

  assert.ok(profileMarkup.includes('Opt-in friend chat sharing and local route privacy'));
  assert.ok(!profileMarkup.includes('Sharing controls will be available'));
  assert.ok(!profileMarkup.includes('not connected in this version'));
});

test('SharedLocationMap renders independent upload and retrieval stage diagnostics without collapsing', async () => {
  if (typeof (globalThis as unknown as { self?: unknown }).self === 'undefined') {
    (globalThis as unknown as { self: unknown }).self = globalThis;
  }
  const { SharedLocationMap } = await import('./SharedLocationMap');

  const uploadFailedMarkup = renderToStaticMarkup(
    React.createElement(SharedLocationMap, {
      theme: 'light',
      currentUserId: 'user-alice',
      session: makeSession({ status: 'active', isActive: true }),
      locations: [],
      isLoading: false,
      isPublishing: true,
      permissionStatus: 'granted',
      error: 'Location sharing hit a server database function error. (publish_live_location · 42702)',
      diagnostics: {
        gpsStage: 'active',
        gpsError: null,
        publishStage: 'failed',
        publishError: {
          message: 'Location sharing hit a server database function error.',
          diagnosticTag: 'publish_live_location · 42702',
        },
        retrievalStage: 'empty',
        retrievalError: null,
        pauseError: null,
        hasCompletedInitialRead: true,
      },
      currentConversationId: 'conv-1',
      onBack: () => undefined,
    })
  );

  assert.ok(uploadFailedMarkup.includes('Could not upload your location'));
  assert.ok(uploadFailedMarkup.includes('publish_live_location · 42702'));
  assert.ok(uploadFailedMarkup.includes('Upload failed (publish_live_location · 42702)'));
  assert.ok(!uploadFailedMarkup.includes('Waiting for their GPS…'));

  const readFailedMarkup = renderToStaticMarkup(
    React.createElement(SharedLocationMap, {
      theme: 'light',
      currentUserId: 'user-alice',
      session: makeSession({ status: 'active', isActive: true }),
      locations: [],
      isLoading: false,
      isPublishing: true,
      permissionStatus: 'granted',
      error: 'Location fetch failed. (get_live_locations · PGRST202)',
      diagnostics: {
        gpsStage: 'active',
        gpsError: null,
        publishStage: 'succeeded',
        publishError: null,
        retrievalStage: 'failed',
        retrievalError: {
          message: 'Location sharing setup is incomplete on the server.',
          diagnosticTag: 'get_live_locations · PGRST202',
        },
        pauseError: null,
        hasCompletedInitialRead: true,
      },
      currentConversationId: 'conv-1',
      onBack: () => undefined,
    })
  );

  assert.ok(readFailedMarkup.includes('Could not load shared locations'));
  assert.ok(readFailedMarkup.includes('get_live_locations · PGRST202'));
  assert.ok(readFailedMarkup.includes('Fetch failed (get_live_locations · PGRST202)'));

  const disabledServicesMap = renderToStaticMarkup(
    React.createElement(SharedLocationMap, {
      theme: 'light',
      currentUserId: 'user-alice',
      session: makeSession({ status: 'active', isActive: true }),
      locations: [],
      isLoading: false,
      isPublishing: true,
      permissionStatus: 'granted',
      error: null,
      diagnostics: {
        gpsStage: 'location_services_disabled',
        gpsError: {
          message: 'Device location services are turned off.',
          diagnosticTag: 'gps · LOCATION_SERVICES_DISABLED',
        },
        publishStage: 'waiting_for_gps',
        publishError: null,
        retrievalStage: 'empty',
        retrievalError: null,
        pauseError: null,
        hasCompletedInitialRead: true,
      },
      currentConversationId: 'conv-1',
      onBack: () => undefined,
    })
  );
  assert.ok(disabledServicesMap.includes('data-testid="shared-map-location-services-disabled-banner"'));
  assert.ok(disabledServicesMap.includes('Location services are off'));

  const approximateMap = renderToStaticMarkup(
    React.createElement(SharedLocationMap, {
      theme: 'light',
      currentUserId: 'user-alice',
      session: makeSession({ status: 'active', isActive: true }),
      locations: [],
      isLoading: false,
      isPublishing: true,
      permissionStatus: 'approximate',
      error: null,
      diagnostics: {
        gpsStage: 'active',
        gpsError: null,
        publishStage: 'publishing',
        publishError: null,
        retrievalStage: 'empty',
        retrievalError: null,
        pauseError: null,
        hasCompletedInitialRead: true,
      },
      currentConversationId: 'conv-1',
      onBack: () => undefined,
    })
  );
  assert.ok(approximateMap.includes('Approximate location is enabled'));
  assert.ok(!approximateMap.includes('Location permission is blocked'));

  const friendConv = makeConversation();
  const activeSession = makeSession({
    status: 'active',
    acceptedAt: '2026-11-19T10:01:00.000Z',
    isActive: true,
  });

  const convDisabledHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: friendConv,
      currentUserId: 'user-alice',
      locationShareSession: activeSession,
      sharedLocation: {
        locations: [],
        isPublishing: true,
        isLoading: false,
        error: null,
        diagnostics: {
          gpsStage: 'location_services_disabled',
          gpsError: { message: 'Enable Location in settings.', diagnosticTag: 'gps · LOCATION_SERVICES_DISABLED' },
          publishStage: 'waiting_for_gps',
          publishError: null,
          retrievalStage: 'idle',
          retrievalError: null,
          pauseError: null,
          hasCompletedInitialRead: true,
        },
        pauseStates: {},
        isOwnLocationPaused: false,
        permissionStatus: 'granted',
        setLocationPaused: async () => true,
      },
    })
  );
  assert.ok(convDisabledHtml.includes('Location services are off'));
  assert.ok(!convDisabledHtml.includes('Live location sharing active'));

  const convApproxHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: friendConv,
      currentUserId: 'user-alice',
      locationShareSession: activeSession,
      sharedLocation: {
        locations: [],
        isPublishing: true,
        isLoading: false,
        error: null,
        diagnostics: {
          gpsStage: 'active',
          gpsError: null,
          publishStage: 'succeeded',
          publishError: null,
          retrievalStage: 'idle',
          retrievalError: null,
          pauseError: null,
          hasCompletedInitialRead: true,
        },
        pauseStates: {},
        isOwnLocationPaused: false,
        permissionStatus: 'approximate',
        setLocationPaused: async () => true,
      },
    })
  );
  assert.ok(convApproxHtml.includes('Live location sharing active'));
  assert.ok(convApproxHtml.includes('Approximate location enabled'));
});
