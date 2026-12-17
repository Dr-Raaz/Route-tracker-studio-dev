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

  // Active indicator appears on the Discover mobile nav button when inside a Group Ride route
  assert.match(html, /aria-current="page"[^>]*data-testid="mobile-nav-discover"/);
});

test('DiscoverScreen renders Group Ride as the only feature in the catalog and excludes Safety Check-In', () => {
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
  assert.ok(!html.includes('Safety Check-In'));
  assert.ok(!html.includes('Wayline'));
});

test('GroupRideDashboardScreen renders Create Ride, Join Ride, Active Rides, Recent Rides, and honest empty states', () => {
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

test('CreateRideScreen renders all 4 transport categories, 20-rider limit, invitation-only policy, and signed-out notice', () => {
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
  assert.ok(html.includes('Invitation-only'));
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

test('JoinRideScreen shows invitation-only policy, code/link/QR entry points, prefilled invites, and signed-out permission notice', () => {
  const signedOutHtml = renderToStaticMarkup(
    React.createElement(JoinRideScreen, {
      auth: signedOutAuth,
      onBack: () => undefined,
      onRedeemInvitation: () => undefined,
      onOpenProfile: () => undefined,
    })
  );

  assert.ok(signedOutHtml.includes('data-testid="join-ride-screen"'));
  assert.ok(signedOutHtml.includes('data-testid="join-ride-policy-notice"'));
  assert.ok(signedOutHtml.includes('data-testid="join-ride-auth-permission-state"'));
  assert.ok(signedOutHtml.includes('data-testid="join-ride-open-profile-btn"'));
  assert.ok(signedOutHtml.includes('data-testid="join-mode-code-tab"'));
  assert.ok(signedOutHtml.includes('data-testid="join-mode-link-tab"'));
  assert.ok(signedOutHtml.includes('data-testid="join-ride-qr-btn"'));

  const signedInHtml = renderToStaticMarkup(
    React.createElement(JoinRideScreen, {
      auth: signedInAuth,
      initialInviteValue: 'GRP-84K2-91MZ-7X3Q',
      onBack: () => undefined,
      onRedeemInvitation: () => undefined,
    })
  );
  assert.ok(!signedInHtml.includes('data-testid="join-ride-auth-permission-state"'));
  assert.ok(signedInHtml.includes('GRP-84K2-91MZ-7X3Q'));
});

test('RideLobbyScreen renders participants, Sweep assignment, leadership transfer, and enforces leader-only controls', () => {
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
      invitations: [
        {
          invitationId: 'inv-1',
          rideId: lobbyWithTwoRiders.id,
          codeHint: 'GRP-...-7X3Q',
          label: null,
          maxUses: 20,
          useCount: 1,
          status: 'active',
          expiresAtIso: '2026-12-18T08:00:00.000Z',
          revokedAtIso: null,
          createdAtIso: '2026-12-17T08:00:00.000Z',
        },
      ],
      issuedInvitation: {
        invitationId: 'inv-1',
        rideId: lobbyWithTwoRiders.id,
        inviteToken: 'gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234',
        inviteCode: 'GRP-84K2-91MZ-7X3Q',
        inviteUrl: 'com.wayline.gps://group-ride/join?grInvite=gri_AbCdEfGhIjKlMnOpQrStUvWxYz1234',
        qrDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        codeHint: 'GRP-...-7X3Q',
        label: null,
        maxUses: 20,
        status: 'active',
        expiresAtIso: '2026-12-18T08:00:00.000Z',
        createdAtIso: '2026-12-17T08:00:00.000Z',
      },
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
  assert.ok(leaderHtml.includes('Sweep Designation'));
  assert.ok(leaderHtml.includes('Unassigned'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-leader-controls"'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-invite-btn"'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-start-btn"'));
  assert.ok(leaderHtml.includes('data-testid="ride-lobby-leave-btn"'));
  assert.ok(leaderHtml.includes('data-testid="assign-sweep-rider-2"'));
  assert.ok(leaderHtml.includes('data-testid="transfer-leader-rider-2"'));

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
  assert.ok(!nonLeaderHtml.includes('data-testid="ride-lobby-invite-btn"'));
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
});

test('Discover and Group Ride files use ChaTrack branding rather than Wayline or Route Tracker', () => {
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
  }
});
