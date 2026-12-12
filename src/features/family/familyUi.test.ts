import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NavShell } from '../../components/NavShell';
import type { AuthState } from '../../services/auth/authState';
import type { ConversationListItem } from '../../services/chat/chatService';
import {
  classifyFamilyLocationStatus,
  FAMILY_CONSENT_DISCLOSURES,
  FAMILY_CONSENT_NON_CLAIM,
  type FamilyPeerRelationship,
} from '../../services/family/familyLogic';
import type {
  FamilyGroup,
  FamilyInvitation,
  FamilyMembership,
} from '../../services/family/familyService';
import { DEFAULT_SETTINGS } from '../../types/settings';
import { ConversationScreen } from '../chat/ConversationScreen';
import { ChatScreen } from '../chat/ChatScreen';
import {
  getActiveLocationShareSessionByPeer,
  getConversationLocationShareViewState,
  selectConversationLocationShareSession,
} from '../chat/chatViewModel';
import { MyProfileScreen } from '../profile/MyProfileScreen';
import { FamilyConsentScreen } from './FamilyConsentScreen';
import { FamilyScreen } from './FamilyScreen';

const parentAuth: AuthState = {
  phase: 'authenticated',
  userId: 'parent-1',
  email: 'parent@example.test',
  profile: {
    user_id: 'parent-1',
    username: 'parent_user',
    display_name: 'Parent User',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  error: null,
};

const group: FamilyGroup = {
  groupId: 'grp-1',
  organizerUserId: 'parent-1',
  name: 'Rivera Family',
  createdAt: '2026-12-04T09:00:00.000Z',
  updatedAt: '2026-12-04T09:00:00.000Z',
};

const incomingInvite: FamilyInvitation = {
  invitationId: 'inv-in-1',
  groupId: 'grp-2',
  groupName: 'Morgan Family',
  direction: 'incoming',
  inviterUserId: 'organizer-2',
  inviterUsername: 'morgan_parent',
  inviterDisplayName: 'Morgan Parent',
  recipientUserId: 'parent-1',
  recipientUsername: 'parent_user',
  recipientDisplayName: 'Parent User',
  status: 'pending',
  createdAt: '2026-12-04T10:00:00.000Z',
  expiresAt: '2026-12-11T10:00:00.000Z',
};

const parentMembership: FamilyMembership = {
  membershipId: 'mem-p1',
  groupId: 'grp-1',
  groupName: 'Rivera Family',
  myRole: 'organizer',
  peerUserId: 'kid-1',
  peerUsername: 'leo_kid',
  peerDisplayName: 'Leo',
  canViewPeerLocation: true,
  isSharingWithPeer: false,
  isLocationPaused: false,
  locationPausedAt: null,
  locationResumedAt: null,
  joinedAt: '2026-12-04T11:00:00.000Z',
  consentVersion: 'family-consent-v1',
  consentAcceptedAt: '2026-12-04T11:00:00.000Z',
};

const kidMembership: FamilyMembership = {
  membershipId: 'mem-k1',
  groupId: 'grp-2',
  groupName: 'Morgan Family',
  myRole: 'member',
  peerUserId: 'organizer-2',
  peerUsername: 'morgan_parent',
  peerDisplayName: 'Morgan Parent',
  canViewPeerLocation: false,
  isSharingWithPeer: true,
  isLocationPaused: false,
  locationPausedAt: null,
  locationResumedAt: null,
  joinedAt: '2026-12-04T11:05:00.000Z',
  consentVersion: 'family-consent-v1',
  consentAcceptedAt: '2026-12-04T11:05:00.000Z',
};

const familyConv: ConversationListItem = {
  conversationId: 'conv-fam-1',
  peerUserId: 'kid-1',
  peerUsername: 'leo_kid',
  peerDisplayName: 'Leo',
  isFriend: false,
  lastMessageId: null,
  lastMessageSenderId: null,
  lastMessageBody: null,
  lastMessageCreatedAt: null,
  lastReadAt: null,
  unreadCount: 0,
  createdAt: '2026-12-04T11:10:00.000Z',
  mutedUntil: null,
};

test('NavShell keeps bottom bar unchanged and never puts Family in main navigation', () => {
  const html = renderToStaticMarkup(
    React.createElement(NavShell, {
      activeRoute: 'profile',
      isRecording: false,
      journeyCount: 0,
      hasUnreadChat: false,
      hasPendingFriendRequests: false,
      theme: 'light',
      onNavigate: () => undefined,
      onToggleTheme: () => undefined,
      children: React.createElement('div', null, 'Body'),
    })
  );

  assert.ok(!html.includes('Family'));
  assert.ok(html.includes('My Profile'));
  assert.ok(html.includes('Chat'));
  assert.ok(html.includes('Connect Friends'));
});

test('MyProfileScreen exposes Family row inside Profile settings', () => {
  const html = renderToStaticMarkup(
    React.createElement(MyProfileScreen, {
      settings: DEFAULT_SETTINGS,
      journeyCount: 0,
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
      auth: parentAuth,
      authBusy: false,
      onUpdateSettings: () => undefined,
      onImportGpxFile: async () => undefined,
      onClearAllData: async () => undefined,
      onSendOtp: async () => true,
      onVerifyOtp: async () => true,
      onSaveProfile: async () => true,
      onSignOut: async () => true,
      onRetryProfileLoad: async () => true,
      family: {
        group,
        incomingInvitations: [incomingInvite],
        outgoingInvitations: [],
        parentMemberships: [parentMembership],
        kidMemberships: [],
        isLoadingLists: false,
        searchResult: null,
        lastSearchedUsername: '',
        isSearching: false,
        searchError: null,
        busyActionKey: null,
        feedback: null,
        onCreateOrRenameGroup: async () => group,
        onSearchCandidate: async () => undefined,
        onClearSearch: () => undefined,
        onSendInvite: async () => true,
        onCancelInvite: async () => true,
        onAcceptInviteWithConsent: async () => true,
        onDeclineInvite: async () => true,
        onRemoveOrLeaveMember: async () => true,
        onOpenFamilyMap: () => undefined,
        onOpenChatWithMember: () => undefined,
      },
    })
  );

  assert.ok(html.includes('data-testid="profile-family-row"'));
  assert.ok(html.includes('1 pending Family invitation'));
  assert.ok(html.includes('For Parents &amp; For Kids'));
});

test('FamilyScreen renders hub (For Parents / For Kids), Parents management view, and Kids invite/membership view', () => {
  const baseProps = {
    auth: parentAuth,
    group,
    incomingInvitations: [incomingInvite],
    outgoingInvitations: [],
    parentMemberships: [parentMembership],
    kidMemberships: [kidMembership],
    isLoadingLists: false,
    searchResult: null,
    lastSearchedUsername: '',
    isSearching: false,
    searchError: null,
    busyActionKey: null,
    feedback: null,
    onCreateOrRenameGroup: async () => group,
    onSearchCandidate: async () => undefined,
    onClearSearch: () => undefined,
    onSendInvite: async () => true,
    onCancelInvite: async () => true,
    onAcceptInviteWithConsent: async () => true,
    onDeclineInvite: async () => true,
    onRemoveOrLeaveMember: async () => true,
    onOpenFamilyMap: () => undefined,
    onOpenChatWithMember: () => undefined,
    onBack: () => undefined,
  };

  const hubHtml = renderToStaticMarkup(React.createElement(FamilyScreen, baseProps));
  assert.ok(hubHtml.includes('data-testid="family-hub-screen"'));
  assert.ok(hubHtml.includes('data-testid="family-for-parents-btn"'));
  assert.ok(hubHtml.includes('data-testid="family-for-kids-btn"'));
  assert.ok(hubHtml.includes(FAMILY_CONSENT_NON_CLAIM));
  assert.ok(hubHtml.includes('1 incoming invite'));

  const parentsOverviewWithGroupHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, { ...baseProps, initialView: 'parents' })
  );
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-parents-screen"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-group-card"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('Rivera Family'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-group-invite-btn"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-group-manage-btn"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-parent-tabs"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-parent-tab-members"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-parent-tab-invitations"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('role="tablist"'));
  assert.ok(!parentsOverviewWithGroupHtml.includes('data-testid="family-parents-nav-grid"'));
  assert.ok(!parentsOverviewWithGroupHtml.includes('data-testid="family-parents-nav-settings"'));
  assert.ok(!parentsOverviewWithGroupHtml.includes('data-testid="family-search-input"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-parents-members-view"'));
  assert.ok(parentsOverviewWithGroupHtml.includes('data-testid="family-parent-members-list"'));

  const parentsOverviewNoGroupHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, { ...baseProps, group: null, initialView: 'parents' })
  );
  assert.ok(parentsOverviewNoGroupHtml.includes('Create Family Group'));
  assert.ok(parentsOverviewNoGroupHtml.includes('data-testid="family-group-name-input"'));
  assert.ok(parentsOverviewNoGroupHtml.includes('data-testid="family-group-save-btn"'));
  assert.ok(parentsOverviewNoGroupHtml.includes('data-testid="family-parent-tabs"'));

  const parentsMembersHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'parents',
      initialParentSection: 'members',
    })
  );
  assert.ok(parentsMembersHtml.includes('data-testid="family-group-card"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-parent-tabs"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-parents-members-view"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-parent-tab-members"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-parent-tab-invitations"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-view-map-kid-1"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-open-chat-kid-1"'));
  assert.ok(parentsMembersHtml.includes('data-testid="family-remove-member-mem-p1"'));

  const parentsInvitationsHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'parents',
      initialParentSection: 'invitations',
    })
  );
  assert.ok(parentsInvitationsHtml.includes('data-testid="family-group-card"'));
  assert.ok(parentsInvitationsHtml.includes('data-testid="family-parent-tabs"'));
  assert.ok(parentsInvitationsHtml.includes('data-testid="family-parents-invitations-view"'));
  assert.ok(parentsInvitationsHtml.includes('data-testid="family-parent-tab-members"'));
  assert.ok(parentsInvitationsHtml.includes('data-testid="family-parent-tab-invitations"'));
  assert.ok(parentsInvitationsHtml.includes('data-testid="family-search-input"'));

  const parentsSettingsHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'parents',
      initialParentSection: 'settings',
    })
  );
  assert.ok(parentsSettingsHtml.includes('data-testid="family-parents-section-back-btn"'));
  assert.ok(parentsSettingsHtml.includes('data-testid="family-parents-settings-view"'));
  assert.ok(parentsSettingsHtml.includes('data-testid="family-group-name-input"'));
  assert.ok(parentsSettingsHtml.includes('Update Group Name'));
  assert.ok(parentsSettingsHtml.includes(FAMILY_CONSENT_NON_CLAIM));

  const kidsHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'kids',
      isPublishing: true,
      publisherGpsStage: 'active',
      lastPublishedAt: '2026-12-04T12:00:00.000Z',
    })
  );
  assert.ok(kidsHtml.includes('data-testid="family-kids-screen"'));
  assert.ok(kidsHtml.includes('data-testid="family-incoming-invite-inv-in-1"'));
  assert.ok(kidsHtml.includes('data-testid="family-decline-invite-inv-in-1"'));
  assert.ok(kidsHtml.includes('data-testid="family-review-invite-inv-in-1"'));
  assert.ok(kidsHtml.includes('data-testid="family-kid-publisher-status"'));
  assert.ok(kidsHtml.includes('You do not automatically see theirs'));
  assert.ok(kidsHtml.includes('data-testid="family-leave-member-mem-k1"'));
});

test('FamilyConsentScreen shows all 8 disclosures, non-claim notice, unchecked checkbox, Decline and Accept & Join', () => {
  const html = renderToStaticMarkup(
    React.createElement(FamilyConsentScreen, {
      invitation: incomingInvite,
      busyActionKey: null,
      feedback: null,
      onAccept: async () => true,
      onDecline: async () => true,
      onBack: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="family-consent-screen"'));
  assert.ok(html.includes(FAMILY_CONSENT_NON_CLAIM));
  assert.ok(html.includes('Morgan Parent'));
  assert.ok(html.includes('@morgan_parent'));
  for (const item of FAMILY_CONSENT_DISCLOSURES) {
    assert.ok(html.includes(item.title), `Missing disclosure title: ${item.title}`);
  }
  assert.ok(html.includes('data-testid="family-consent-checkbox"'));
  assert.ok(!html.includes('checked=""'));
  assert.ok(html.includes('data-testid="family-consent-decline-btn"'));
  assert.ok(html.includes('data-testid="family-consent-accept-btn"'));
});

test('ConversationScreen authorizes non-friend Family chat and routes Parent Earth button directly without request popup', () => {
  const parentRel: FamilyPeerRelationship = {
    membershipId: 'mem-p1',
    groupId: 'grp-1',
    groupName: 'Rivera Family',
    isFamilyMember: true,
    canViewPeerLocation: true,
    isSharingWithPeer: false,
    joinedAt: '2026-12-04T11:00:00.000Z',
  };

  const parentHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: familyConv,
      familyRelationship: parentRel,
      currentUserId: 'parent-1',
      onSendMessage: async () => true,
      onOpenFamilyMap: () => undefined,
    })
  );
  assert.ok(parentHtml.includes('data-testid="conversation-family-badge"'));
  assert.ok(!parentHtml.includes('data-testid="conversation-readonly-notice"'));
  assert.ok(parentHtml.includes('data-testid="family-direct-map-hint"'));
  assert.ok(parentHtml.includes('aria-label="Open Family live map"'));
  assert.ok(!parentHtml.includes('data-testid="location-share-popup"'));

  const childRel: FamilyPeerRelationship = {
    membershipId: 'mem-k1',
    groupId: 'grp-2',
    groupName: 'Morgan Family',
    isFamilyMember: true,
    canViewPeerLocation: false,
    isSharingWithPeer: true,
    joinedAt: '2026-12-04T11:05:00.000Z',
  };

  const childHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: {
        ...familyConv,
        peerUserId: 'organizer-2',
        peerUsername: 'morgan_parent',
        peerDisplayName: 'Morgan Parent',
      },
      familyRelationship: childRel,
      currentUserId: 'kid-1',
      onSendMessage: async () => true,
      onRequestLocationShare: async () => null,
    })
  );
  assert.ok(childHtml.includes('data-testid="conversation-family-badge"'));
  assert.ok(!childHtml.includes('data-testid="family-direct-map-hint"'));
  assert.ok(childHtml.includes('aria-label="Location sharing"'));

  const chatListHtml = renderToStaticMarkup(
    React.createElement(ChatScreen, {
      auth: parentAuth,
      conversations: [familyConv],
      friends: [],
      familyPeerLookup: { 'kid-1': parentRel },
      selectedConversationId: familyConv.conversationId,
      selectedConversation: familyConv,
      messages: [],
      hasMoreMessages: false,
      isLoadingConversations: false,
      isLoadingMessages: false,
      isLoadingOlder: false,
      isSending: false,
      isOpeningConversation: false,
      error: null,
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
  assert.ok(chatListHtml.includes('>Family<'));
  assert.ok(!chatListHtml.includes('No longer friends'));
});

test('chatViewModel supports normal location share sessions for non-friend Family peers', () => {
  const familyPeerIds = new Set(['organizer-2']);
  const session = {
    sessionId: 'sess-fam-1',
    peerUserId: 'organizer-2',
    peerUsername: 'morgan_parent',
    peerDisplayName: 'Morgan Parent',
    isFriend: false,
    requesterId: 'kid-1',
    recipientId: 'organizer-2',
    status: 'active' as const,
    requestedAt: '2026-12-04T11:50:00.000Z',
    acceptedAt: '2026-12-04T11:51:00.000Z',
    expiresAt: '2099-12-04T12:20:00.000Z',
    endedAt: null,
    endedBy: null,
    canAccept: false,
    canDecline: false,
    isActive: true,
  };

  assert.equal(getActiveLocationShareSessionByPeer([session], Date.now()).size, 0);
  assert.equal(getActiveLocationShareSessionByPeer([session], Date.now(), familyPeerIds).size, 1);
  assert.equal(
    selectConversationLocationShareSession([session], 'organizer-2', Date.now(), familyPeerIds)?.sessionId,
    'sess-fam-1'
  );
  assert.equal(
    getConversationLocationShareViewState(session, 'kid-1', false, Date.now(), true).kind,
    'active'
  );
  assert.equal(
    getConversationLocationShareViewState(null, 'kid-1', false, Date.now(), true).canRequest,
    true
  );
});

test('SharedLocationMap familyMode renders freshness/offline status labels without End sharing or friend Pause controls', async () => {
  (globalThis as { self?: unknown }).self ??= globalThis;
  const { SharedLocationMap } = await import('../chat/SharedLocationMap');

  const staleClassification = classifyFamilyLocationStatus({
    snapshot: {
      subjectUserId: 'kid-1',
      latitude: 51.5074,
      longitude: -0.1278,
      accuracyMeters: 15,
      heading: null,
      speedMetersPerSecond: null,
      capturedAt: '2026-12-04T11:55:00.000Z',
      updatedAt: '2026-12-04T11:55:01.000Z',
      peerLastSeenAt: '2026-12-04T11:59:00.000Z',
      serverNow: '2026-12-04T12:00:00.000Z',
    },
    fetchedAtClientMs: Date.parse('2026-12-04T12:00:00.000Z'),
    isViewerOnline: true,
    isLoading: false,
    error: null,
    nowMs: Date.parse('2026-12-04T12:00:00.000Z'),
  });

  const html = renderToStaticMarkup(
    React.createElement(SharedLocationMap, {
      theme: 'light',
      currentUserId: 'parent-1',
      familyMode: {
        peerUserId: 'kid-1',
        peerUsername: 'leo_kid',
        peerDisplayName: 'Leo',
        groupName: 'Rivera Family',
        classification: staleClassification,
        isRefreshing: false,
        onRefresh: () => undefined,
      },
      locations: [
        {
          userId: 'kid-1',
          latitude: 51.5074,
          longitude: -0.1278,
          accuracyMeters: 15,
          heading: null,
          speedMetersPerSecond: null,
          capturedAt: '2026-12-04T11:55:00.000Z',
          updatedAt: '2026-12-04T11:55:01.000Z',
        },
      ],
      isLoading: false,
      isPublishing: false,
      error: null,
      currentConversationId: 'conv-fam-1',
      onBack: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="family-live-map"'));
  assert.ok(html.includes('Family live map'));
  assert.ok(html.includes('Viewing Leo · Rivera Family'));
  assert.ok(html.includes('data-testid="family-map-refresh-btn"'));
  assert.ok(!html.includes('data-testid="end-location-sharing-btn"'));
  assert.ok(!html.includes('>Pause<'));
  assert.ok(html.includes('Stale location'));
  assert.ok(html.includes('data-testid="family-map-last-updated"'));
  assert.ok(html.includes('5m ago'));
});

test('FamilyScreen Parent Pause/Resume controls and Child read-only paused UI enforce strict organizer ownership', () => {
  const pausedParentMembership: FamilyMembership = {
    ...parentMembership,
    isLocationPaused: true,
    locationPausedAt: '2026-12-05T01:00:00.000Z',
  };
  const pausedKidMembership: FamilyMembership = {
    ...kidMembership,
    isLocationPaused: true,
    locationPausedAt: '2026-12-05T01:00:00.000Z',
  };

  const baseProps = {
    auth: parentAuth,
    group,
    incomingInvitations: [],
    outgoingInvitations: [],
    parentMemberships: [parentMembership],
    kidMemberships: [kidMembership],
    isLoadingLists: false,
    searchResult: null,
    lastSearchedUsername: '',
    isSearching: false,
    searchError: null,
    busyActionKey: null,
    feedback: null,
    onCreateOrRenameGroup: async () => group,
    onSearchCandidate: async () => undefined,
    onClearSearch: () => undefined,
    onSendInvite: async () => true,
    onCancelInvite: async () => true,
    onAcceptInviteWithConsent: async () => true,
    onDeclineInvite: async () => true,
    onRemoveOrLeaveMember: async () => true,
    onSetMemberLocationPaused: async () => true,
    onOpenFamilyMap: () => undefined,
    onOpenChatWithMember: () => undefined,
    onBack: () => undefined,
  };

  const parentsActiveHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'parents',
      initialParentSection: 'members',
    })
  );
  assert.ok(parentsActiveHtml.includes('data-testid="family-pause-member-kid-1"'));
  assert.ok(parentsActiveHtml.includes('Pause Location'));
  assert.ok(!parentsActiveHtml.includes('data-testid="family-resume-member-kid-1"'));

  const parentsPausedHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'parents',
      initialParentSection: 'members',
      parentMemberships: [pausedParentMembership],
    })
  );
  assert.ok(parentsPausedHtml.includes('data-testid="family-member-paused-badge-kid-1"'));
  assert.ok(parentsPausedHtml.includes('Location paused'));
  assert.ok(parentsPausedHtml.includes('data-testid="family-resume-member-kid-1"'));
  assert.ok(parentsPausedHtml.includes('Resume Location'));
  assert.ok(parentsPausedHtml.includes('data-testid="family-remove-member-mem-p1"'));

  const kidsPausedHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      initialView: 'kids',
      kidMemberships: [pausedKidMembership],
    })
  );
  assert.ok(kidsPausedHtml.includes('data-testid="family-kid-paused-badge-mem-k1"'));
  assert.ok(kidsPausedHtml.includes('Location paused by organizer'));
  assert.ok(kidsPausedHtml.includes('Family location updates paused by organizer'));
  assert.ok(!kidsPausedHtml.includes('Resume Location'));
  assert.ok(!kidsPausedHtml.includes('Pause Location'));
});

test('ConversationScreen shows End Sharing for Parent in Family conversation ONLY when an active normal share session exists', () => {
  const parentRel: FamilyPeerRelationship = {
    membershipId: 'mem-p1',
    groupId: 'grp-1',
    groupName: 'Rivera Family',
    isFamilyMember: true,
    canViewPeerLocation: true,
    isSharingWithPeer: false,
    isLocationPaused: false,
    joinedAt: '2026-12-04T11:00:00.000Z',
  };

  const withoutNormalSessionHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: familyConv,
      familyRelationship: parentRel,
      currentUserId: 'parent-1',
      locationShareSession: null,
      onSendMessage: async () => true,
      onEndLocationShare: async () => true,
      onOpenFamilyMap: () => undefined,
    })
  );
  assert.ok(!withoutNormalSessionHtml.includes('data-testid="conversation-end-location-sharing-btn"'));

  const declinedNormalSessionHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: familyConv,
      familyRelationship: parentRel,
      currentUserId: 'parent-1',
      locationShareSession: {
        sessionId: 'sess-declined',
        peerUserId: 'kid-1',
        peerUsername: 'leo_kid',
        peerDisplayName: 'Leo',
        isFriend: false,
        requesterId: 'kid-1',
        recipientId: 'parent-1',
        status: 'declined',
        requestedAt: '2026-12-04T11:50:00.000Z',
        acceptedAt: null,
        expiresAt: '2099-12-04T12:20:00.000Z',
        endedAt: '2026-12-04T11:52:00.000Z',
        endedBy: 'parent-1',
        canAccept: false,
        canDecline: false,
        isActive: false,
      },
      onSendMessage: async () => true,
      onEndLocationShare: async () => true,
      onOpenFamilyMap: () => undefined,
    })
  );
  assert.ok(!declinedNormalSessionHtml.includes('data-testid="conversation-end-location-sharing-btn"'));

  const activeNormalSessionHtml = renderToStaticMarkup(
    React.createElement(ConversationScreen, {
      conversation: familyConv,
      familyRelationship: { ...parentRel, isLocationPaused: true },
      currentUserId: 'parent-1',
      locationShareSession: {
        sessionId: 'sess-active-fam',
        peerUserId: 'kid-1',
        peerUsername: 'leo_kid',
        peerDisplayName: 'Leo',
        isFriend: false,
        requesterId: 'kid-1',
        recipientId: 'parent-1',
        status: 'active',
        requestedAt: '2026-12-04T11:50:00.000Z',
        acceptedAt: '2026-12-04T11:51:00.000Z',
        expiresAt: '2099-12-04T12:20:00.000Z',
        endedAt: null,
        endedBy: null,
        canAccept: false,
        canDecline: false,
        isActive: true,
      },
      onSendMessage: async () => true,
      onEndLocationShare: async () => true,
      onOpenFamilyMap: () => undefined,
    })
  );
  assert.ok(activeNormalSessionHtml.includes('data-testid="location-share-active-card"'));
  assert.ok(activeNormalSessionHtml.includes('data-testid="conversation-end-location-sharing-btn"'));
  assert.ok(activeNormalSessionHtml.includes('End Sharing'));
  assert.ok(activeNormalSessionHtml.includes('data-testid="conversation-family-paused-notice"'));
});

test('SharedLocationMap familyMode supports Pause/Resume overlay even with viewerLocalPosition and normal-share End Sharing', async () => {
  (globalThis as { self?: unknown }).self ??= globalThis;
  const { SharedLocationMap } = await import('../chat/SharedLocationMap');

  const pausedClassification = classifyFamilyLocationStatus({
    snapshot: null,
    isViewerOnline: true,
    isLoading: false,
    error: null,
    isPaused: true,
    pausedAt: '2026-12-05T02:00:00.000Z',
  });

  const pausedMapHtml = renderToStaticMarkup(
    React.createElement(SharedLocationMap, {
      theme: 'light',
      currentUserId: 'parent-1',
      familyMode: {
        membershipId: 'mem-p1',
        peerUserId: 'kid-1',
        peerUsername: 'leo_kid',
        peerDisplayName: 'Leo',
        groupName: 'Rivera Family',
        classification: pausedClassification,
        isRefreshing: false,
        isLocationPaused: true,
        onRefresh: () => undefined,
        onTogglePause: () => undefined,
        normalLocationShare: {
          session: {
            sessionId: 'sess-active-fam',
            peerUserId: 'kid-1',
            peerUsername: 'leo_kid',
            peerDisplayName: 'Leo',
            isFriend: false,
            requesterId: 'kid-1',
            recipientId: 'parent-1',
            status: 'active',
            requestedAt: '2026-12-05T01:50:00.000Z',
            acceptedAt: '2026-12-05T01:51:00.000Z',
            expiresAt: '2099-12-05T02:51:00.000Z',
            endedAt: null,
            endedBy: null,
            canAccept: false,
            canDecline: false,
            isActive: true,
          },
          isEnding: false,
          onEnd: async () => true,
        },
      },
      // Parent local marker present even though child coordinates are paused & cleared
      locations: [
        {
          userId: 'parent-1',
          latitude: 51.5,
          longitude: -0.1,
          accuracyMeters: 10,
          heading: null,
          speedMetersPerSecond: null,
          capturedAt: '2026-12-05T02:00:00.000Z',
          updatedAt: '2026-12-05T02:00:00.000Z',
        },
      ],
      isLoading: false,
      isPublishing: false,
      error: null,
      currentConversationId: 'conv-fam-1',
      onBack: () => undefined,
    })
  );

  assert.ok(pausedMapHtml.includes('data-testid="shared-map-empty-overlay"'));
  assert.ok(pausedMapHtml.includes('Location paused'));
  assert.ok(pausedMapHtml.includes('data-testid="family-map-toggle-pause-btn"'));
  assert.ok(pausedMapHtml.includes('Resume Location'));
  assert.ok(pausedMapHtml.includes('data-testid="family-map-end-normal-sharing-btn"'));
  assert.ok(pausedMapHtml.includes('End Sharing'));
  assert.ok(!pausedMapHtml.includes('data-testid="end-location-sharing-btn"'));
  assert.ok(!pausedMapHtml.includes('>Pause<'));
});

test('FamilyScreen distinguishes location_services_disabled, signal_unavailable, upload failure, permission_denied, and approximate precision warnings', () => {
  const baseProps = {
    auth: parentAuth,
    group,
    incomingInvitations: [],
    outgoingInvitations: [],
    parentMemberships: [],
    kidMemberships: [kidMembership],
    isLoadingLists: false,
    searchResult: null,
    lastSearchedUsername: '',
    isSearching: false,
    searchError: null,
    busyActionKey: null,
    feedback: null,
    initialView: 'kids' as const,
    onCreateOrRenameGroup: async () => group,
    onSearchCandidate: async () => undefined,
    onClearSearch: () => undefined,
    onSendInvite: async () => true,
    onCancelInvite: async () => true,
    onAcceptInviteWithConsent: async () => true,
    onDeclineInvite: async () => true,
    onRemoveOrLeaveMember: async () => true,
    onOpenFamilyMap: () => undefined,
    onOpenChatWithMember: () => undefined,
    onBack: () => undefined,
  };

  const disabledHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      isPublishing: true,
      publisherGpsStage: 'location_services_disabled',
      permissionStatus: 'granted',
    })
  );
  assert.ok(disabledHtml.includes('Location services are off'));
  assert.ok(!disabledHtml.includes('Live Family location publishing active'));

  const weakHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      isPublishing: true,
      publisherGpsStage: 'signal_unavailable',
      permissionStatus: 'granted',
    })
  );
  assert.ok(weakHtml.includes('Waiting for GPS signal'));
  assert.ok(!weakHtml.includes('Live Family location publishing active'));

  const uploadErrorHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      isPublishing: true,
      publisherGpsStage: 'active',
      permissionStatus: 'granted',
      publisherError: 'Offline — Family location updates will resume when connection returns.',
    })
  );
  assert.ok(uploadErrorHtml.includes('Family location upload failed'));
  assert.ok(!uploadErrorHtml.includes('Live Family location publishing active'));

  const approximateHtml = renderToStaticMarkup(
    React.createElement(FamilyScreen, {
      ...baseProps,
      isPublishing: true,
      publisherGpsStage: 'active',
      permissionStatus: 'approximate',
      lastPublishedAt: '2026-12-04T12:00:00.000Z',
    })
  );
  assert.ok(approximateHtml.includes('Live Family location publishing active'));
  assert.ok(approximateHtml.includes('data-testid="family-kid-approximate-warning"'));
});
