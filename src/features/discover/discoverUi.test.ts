import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NavShell } from '../../components/NavShell';
import { DISCOVER_FEATURES } from './discoverCatalog';
import { DiscoverScreen } from './DiscoverScreen';
import { GroupRideDashboardScreen } from '../groupRide/GroupRideDashboardScreen';
import { CreateRideScreen } from '../groupRide/CreateRideScreen';
import { JoinRideScreen } from '../groupRide/JoinRideScreen';
import { RideLobbyScreen } from '../groupRide/RideLobbyScreen';
import { createDraftGroupRideLobby } from '../groupRide/groupRideLogic';
import type { AuthState } from '../../services/auth/authState';
import type { CompletedGroupRideSummary } from '../groupRide/groupRideTypes';

const signedInAuth: AuthState = {
  phase: 'authenticated',
  userId: 'user-leader-1',
  email: 'rider@example.com',
  error: null,
  profile: {
    user_id: 'user-leader-1',
    username: 'alex_rider',
    display_name: 'Alex Rider',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
};

const signedOutAuth: AuthState = {
  phase: 'signed-out',
  userId: null,
  email: null,
  error: null,
  profile: null,
};

test('NavShell includes Discover in desktop and mobile navigation while keeping Discover highlighted for Group Ride sub-routes', () => {
  const html = renderToStaticMarkup(
    React.createElement(NavShell, {
      activeRoute: 'group-ride-lobby',
      isRecording: false,
      journeyCount: 2,
      theme: 'light',
      onNavigate: () => undefined,
      onToggleTheme: () => undefined,
      children: React.createElement('div', null, 'Body'),
    })
  );

  assert.ok(html.includes('data-testid="desktop-nav-discover"'));
  assert.ok(html.includes('data-testid="mobile-nav-discover"'));
  assert.ok(html.includes('Discover'));
  assert.ok(html.includes('Live Track'));
  assert.ok(html.includes('History (2)'));
  assert.ok(html.includes('Chat'));
  assert.ok(html.includes('Connect Friends'));
  assert.ok(html.includes('My Profile'));
  assert.ok(html.includes('grid-cols-6'));
  assert.ok(!html.includes('Safety Check-In'));
  assert.ok(!html.includes('Family'));

  assert.match(html, /aria-current="page"[^>]*data-testid="mobile-nav-discover"/);
});

test('DiscoverScreen renders Group Ride as the only feature in the catalog without invitation-only wording', () => {
  assert.equal(DISCOVER_FEATURES.length, 1);
  assert.equal(DISCOVER_FEATURES[0].id, 'group-ride');

  const html = renderToStaticMarkup(
    React.createElement(DiscoverScreen, {
      onOpenFeature: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="discover-screen"'));
  assert.ok(html.includes('data-testid="discover-feature-group-ride"'));
  assert.ok(html.includes('data-testid="open-feature-group-ride-btn"'));
  assert.ok(html.includes('Group Ride'));
  assert.ok(!/invitation-only/i.test(html));
  assert.ok(!html.includes('Safety Check-In'));
  assert.ok(!html.includes('Wayline'));
});

test('GroupRideDashboardScreen renders Create Ride, Join Ride, Active Rides, Recent Rides, and honest empty states without invitation links', () => {
  const emptyHtml = renderToStaticMarkup(
    React.createElement(GroupRideDashboardScreen, {
      activeRides: [],
      recentRides: [],
      onBackToDiscover: () => undefined,
      onOpenCreateRide: () => undefined,
      onOpenJoinRide: () => undefined,
    })
  );

  assert.ok(emptyHtml.includes('data-testid="group-ride-dashboard-screen"'));
  assert.ok(emptyHtml.includes('data-testid="group-ride-section-create"'));
  assert.ok(emptyHtml.includes('data-testid="group-ride-section-join"'));
  assert.ok(emptyHtml.includes('data-testid="group-ride-section-active"'));
  assert.ok(emptyHtml.includes('data-testid="group-ride-section-recent"'));
  assert.ok(emptyHtml.includes('data-testid="group-ride-active-empty"'));
  assert.ok(emptyHtml.includes('data-testid="group-ride-recent-empty"'));
  assert.ok(emptyHtml.includes('No active group rides'));
  assert.ok(emptyHtml.includes('No completed group rides yet'));
  assert.ok(!/invitation-only/i.test(emptyHtml));
  assert.ok(emptyHtml.includes('Friend invites &amp; group credentials'));
  assert.ok(!/\bqr\b/i.test(emptyHtml));

  const recentRide: CompletedGroupRideSummary = {
    id: 'completed-1',
    name: 'Morning Valley Loop',
    destination: 'Summit Cafe',
    transportCategory: 'motorcycle',
    startedAtIso: '2026-12-10T06:00:00.000Z',
    endedAtIso: '2026-12-10T07:30:00.000Z',
    participantCount: 4,
    distanceMeters: 45200,
    durationMs: 5400000,
    routeCoordinates: [
      [-122.4194, 37.7749],
      [-122.4294, 37.7849],
    ],
  };

  const withRecentHtml = renderToStaticMarkup(
    React.createElement(GroupRideDashboardScreen, {
      activeRides: [],
      recentRides: [recentRide],
      onBackToDiscover: () => undefined,
      onOpenCreateRide: () => undefined,
      onOpenJoinRide: () => undefined,
    })
  );
  assert.ok(withRecentHtml.includes('data-testid="recent-group-ride-completed-1"'));
  assert.ok(withRecentHtml.includes('Morning Valley Loop'));
});

test('CreateRideScreen renders all 4 transport categories, 20-rider limit, restricted policy, and signed-out notice', () => {
  const html = renderToStaticMarkup(
    React.createElement(CreateRideScreen, {
      auth: signedInAuth,
      onCancel: () => undefined,
      onCreateRide: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="create-ride-screen"'));
  assert.ok(html.includes('data-testid="create-ride-name-input"'));
  assert.ok(html.includes('data-testid="create-ride-destination-input"'));
  assert.ok(html.includes('data-testid="create-ride-description-input"'));
  assert.ok(html.includes('data-testid="transport-option-motorcycle"'));
  assert.ok(html.includes('data-testid="transport-option-car"'));
  assert.ok(html.includes('data-testid="transport-option-bicycle"'));
  assert.ok(html.includes('data-testid="transport-option-walking"'));
  assert.ok(html.includes('20 (including leader)'));
  assert.ok(html.includes('Restricted (Leader-approved)'));
  assert.ok(!html.includes('data-testid="create-ride-allow-qr"'));
  assert.ok(html.includes('data-testid="create-ride-allow-credentials"'));
  assert.ok(html.includes('data-testid="create-ride-allow-friends"'));
  assert.ok(html.includes('data-testid="create-ride-group-username-input"'));
  assert.ok(html.includes('data-testid="create-ride-group-password-input"'));
  assert.ok(!/invitation-only/i.test(html));
  assert.ok(!/\bqr\b/i.test(html));
  assert.ok(html.includes('Alex Rider (Automatic)'));
  assert.ok(html.includes('data-testid="create-ride-cancel-btn"'));
  assert.ok(html.includes('data-testid="create-ride-submit-btn"'));
  assert.ok(html.includes('Create Group Ride'));
  assert.ok(!html.includes('data-testid="create-ride-auth-permission-state"'));

  const signedOutCreateHtml = renderToStaticMarkup(
    React.createElement(CreateRideScreen, {
      auth: signedOutAuth,
      onCancel: () => undefined,
      onCreateRide: () => undefined,
      onOpenProfile: () => undefined,
    })
  );
  assert.ok(signedOutCreateHtml.includes('data-testid="create-ride-auth-permission-state"'));
  assert.ok(signedOutCreateHtml.includes('data-testid="create-ride-open-profile-btn"'));
});

test('JoinRideScreen renders Friend Invites and Group Credentials tabs without QR or invitation links', () => {
  const signedOutHtml = renderToStaticMarkup(
    React.createElement(JoinRideScreen, {
      auth: signedOutAuth,
      onBack: () => undefined,
      onOpenProfile: () => undefined,
    })
  );

  assert.ok(signedOutHtml.includes('data-testid="join-ride-screen"'));
  assert.ok(signedOutHtml.includes('data-testid="join-ride-auth-permission-state"'));
  assert.ok(signedOutHtml.includes('data-testid="join-ride-open-profile-btn"'));
  assert.ok(signedOutHtml.includes('data-testid="join-tab-invites"'));
  assert.ok(!signedOutHtml.includes('data-testid="join-tab-qr"'));
  assert.ok(signedOutHtml.includes('data-testid="join-tab-credentials"'));
  assert.ok(!signedOutHtml.includes('data-testid="join-mode-link-tab"'));
  assert.ok(!/\bqr\b/i.test(signedOutHtml));

  const signedInHtml = renderToStaticMarkup(
    React.createElement(JoinRideScreen, {
      auth: signedInAuth,
      onBack: () => undefined,
    })
  );
  assert.ok(!signedInHtml.includes('data-testid="join-ride-auth-permission-state"'));
  assert.ok(!signedInHtml.includes('data-testid="join-tab-qr"'));
  assert.ok(signedInHtml.includes('data-testid="join-tab-invites"'));
  assert.ok(signedInHtml.includes('data-testid="join-tab-credentials"'));
});

test('RideLobbyScreen renders participants, Sweep assignment, leadership transfer, and Start/Leave controls with no invitation controls', () => {
  const baseLobby = createDraftGroupRideLobby(
    {
      name: 'Highland Pass Ride',
      destination: 'Summit Station',
      description: 'Steady pace',
      transportCategory: 'motorcycle',
    },
    signedInAuth
  );
  const lobbyWithTwoRiders = {
    ...baseLobby,
    isServerBacked: true,
    participants: [
      ...baseLobby.participants,
      {
        userId: 'rider-2',
        displayName: 'Sam Rider',
        username: 'sam_rider',
        role: 'rider' as const,
        transportCategory: 'car' as const,
        readiness: 'waiting' as const,
        isCurrentUser: false,
      },
    ],
  };

  const leaderHtml = renderToStaticMarkup(
    React.createElement(RideLobbyScreen, {
      ride: lobbyWithTwoRiders,
      currentUserId: 'user-leader-1',
      onBack: () => undefined,
      onStartRide: () => undefined,
      onLeaveRide: () => undefined,
      onAssignSweep: () => undefined,
      onTransferLeader: () => undefined,
    })
  );

  assert.ok(leaderHtml.includes('data-testid="ride-lobby-screen"'));
  assert.ok(leaderHtml.includes('Highland Pass Ride'));
  assert.ok(leaderHtml.includes('2 / 20 riders'));
  assert.ok(leaderHtml.includes('Restricted'));
  assert.ok(leaderHtml.includes('Sweep Designation'));
  assert.ok(leaderHtml.includes('Unassigned'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-leader-controls"'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-start-btn"'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-leave-btn"'));
  assert.ok(leaderHtml.includes('data-testid="assign-sweep-rider-2"'));
  assert.ok(leaderHtml.includes('data-testid="transfer-leader-rider-2"'));
  assert.ok(!leaderHtml.includes('data-testid="ride-lobby-invite-btn"'));
  assert.ok(!leaderHtml.includes('data-testid="ride-lobby-invite-panel"'));
  assert.ok(!leaderHtml.includes('Invite Participants'));
  assert.ok(!/invitation-only/i.test(leaderHtml));

  const nonLeaderHtml = renderToStaticMarkup(
    React.createElement(RideLobbyScreen, {
      ride: lobbyWithTwoRiders,
      currentUserId: 'rider-2',
      onBack: () => undefined,
      onStartRide: () => undefined,
      onLeaveRide: () => undefined,
      onAssignSweep: () => undefined,
      onTransferLeader: () => undefined,
      onSetReadiness: () => undefined,
    })
  );

  assert.ok(!nonLeaderHtml.includes('data-testid="ride-lobby-leader-controls"'));
  assert.ok(!nonLeaderHtml.includes('data-testid="ride-lobby-start-btn"'));
  assert.ok(!nonLeaderHtml.includes('data-testid="assign-sweep-rider-2"'));
  assert.ok(!nonLeaderHtml.includes('data-testid="transfer-leader-rider-2"'));
  assert.ok(nonLeaderHtml.includes('data-testid="ride-lobby-readiness-btn"'));
  assert.ok(nonLeaderHtml.includes('data-testid="ride-lobby-leave-btn"'));
});

test('GroupRideMapScreen renders dedicated map screen with Follow button, Participant toggle, Alerts, End Ride, and honest GPS waiting state', async () => {
  (globalThis as { self?: unknown }).self ??= globalThis;
  const { GroupRideMapScreen } = await import('../groupRide/GroupRideMapScreen');

  const lobby = createDraftGroupRideLobby(
    {
      name: 'Sunset Loop',
      destination: '',
      description: '',
      transportCategory: 'car',
    },
    signedInAuth
  );

  const html = renderToStaticMarkup(
    React.createElement(GroupRideMapScreen, {
      ride: lobby,
      currentUserId: 'user-leader-1',
      theme: 'light',
      onBack: () => undefined,
      onEndRide: () => undefined,
    })
  );

  assert.ok(html.includes('data-testid="group-ride-live-screen"'));
  assert.ok(html.includes('data-testid="group-ride-map-canvas"'));
  assert.ok(html.includes('data-testid="group-ride-gps-connection-status"'));
  assert.ok(html.includes('data-testid="group-ride-waiting-state"'));
  assert.ok(html.includes('Waiting for live GPS &amp; group sync'));
  assert.ok(html.includes('data-testid="group-ride-follow-btn"'));
  assert.ok(html.includes('data-testid="group-ride-participants-toggle-btn"'));
  assert.ok(html.includes('data-testid="group-ride-alert-fuel-btn"'));
  assert.ok(html.includes('data-testid="group-ride-alert-break-btn"'));
  assert.ok(html.includes('data-testid="group-ride-alert-help-btn"'));
  assert.ok(html.includes('data-testid="group-ride-alert-sos-btn"'));
  assert.ok(html.includes('data-testid="group-ride-end-btn"'));
  assert.ok(html.includes('End Ride'));

  const errorHtml = renderToStaticMarkup(
    React.createElement(GroupRideMapScreen, {
      ride: lobby,
      currentUserId: 'user-leader-1',
      theme: 'light',
      localRecordingActive: false,
      recordingError: 'Location permission required.',
      onRetryRecording: () => undefined,
      onBack: () => undefined,
      onEndRide: () => undefined,
    })
  );
  assert.ok(errorHtml.includes('data-testid="group-ride-local-recording-error"'));
  assert.ok(errorHtml.includes('data-testid="group-ride-local-recording-retry-btn"'));
  assert.ok(!errorHtml.includes('data-testid="group-ride-local-recording-status"'));
});

test('Discover and Group Ride files use ChaTrack branding and have no leftover QR or invite-link code', () => {
  const checkedFiles = [
    'src/features/discover/discoverCatalog.ts',
    'src/features/discover/DiscoverScreen.tsx',
    'src/features/groupRide/GroupRideDashboardScreen.tsx',
    'src/features/groupRide/CreateRideScreen.tsx',
    'src/features/groupRide/JoinRideScreen.tsx',
    'src/features/groupRide/RideLobbyScreen.tsx',
    'src/features/groupRide/GroupRideMapScreen.tsx',
  ];
  for (const relPath of checkedFiles) {
    const src = fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
    assert.doesNotMatch(src, /Wayline|Route Tracker|Safety Check-In/);
    assert.doesNotMatch(src, /BarcodeDetector|grInvite|invitation-only|jsqr|\bqr\b|allow-qr|tab-qr/i);
  }
});
