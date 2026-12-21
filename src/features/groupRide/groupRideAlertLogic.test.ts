import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canAcknowledgeGroupRideAlert,
  canResolveGroupRideSos,
  getAlertRemainingCooldownMs,
  GROUP_RIDE_ALERT_LOCATION_MAX_AGE_MS,
  GROUP_RIDE_ALERT_META,
  mergeGroupRideAlerts,
  normalizeGroupRideAlertRow,
  selectFreshAlertLocation,
  selectIncomingAlertBanners,
} from './groupRideAlertLogic';
import type { GroupRideParticipantLocation } from './groupRideLiveLocationLogic';
import type { GroupRideAlertItem, GroupRideAlertKind } from './groupRideTypes';

function makeLiveLocation(overrides: Partial<GroupRideParticipantLocation> = {}): GroupRideParticipantLocation {
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  return {
    rideId: 'ride-1',
    userId: 'user-1',
    latitude: 37.7749,
    longitude: -122.4194,
    accuracyMeters: 8.5,
    headingDegrees: 90,
    speedMps: 12,
    capturedAtIso: new Date(now - 5_000).toISOString(),
    capturedAtMs: now - 5_000,
    updatedAtIso: new Date(now - 4_000).toISOString(),
    updatedAtMs: now - 4_000,
    serverClockOffsetMs: 0,
    ...overrides,
  };
}

function makeAlert(overrides: Partial<GroupRideAlertItem> = {}): GroupRideAlertItem {
  const baseMs = Date.parse('2026-12-21T12:00:00.000Z');
  return {
    id: 'alert-1',
    rideId: 'ride-1',
    senderUserId: 'sender-1',
    senderDisplayName: 'Alex',
    senderUsername: 'alex',
    senderRole: 'rider',
    kind: 'fuel',
    status: 'active',
    location: null,
    resolvedByUserId: null,
    resolvedByDisplayName: null,
    resolvedAtIso: null,
    acknowledgementCount: 0,
    acknowledgedByMe: false,
    acknowledgements: [],
    createdAtIso: new Date(baseMs).toISOString(),
    createdAtMs: baseMs,
    updatedAtIso: new Date(baseMs).toISOString(),
    updatedAtMs: baseMs,
    serverClockOffsetMs: 0,
    ...overrides,
  };
}

test('all four alert kinds have differentiated priority and notification channels', () => {
  const kinds: GroupRideAlertKind[] = ['fuel', 'break', 'help', 'sos'];
  for (const kind of kinds) {
    assert.equal(GROUP_RIDE_ALERT_META[kind].kind, kind);
    assert.ok(GROUP_RIDE_ALERT_META[kind].headline.length > 0);
  }
  assert.ok(GROUP_RIDE_ALERT_META.help.priority > GROUP_RIDE_ALERT_META.fuel.priority);
  assert.ok(GROUP_RIDE_ALERT_META.sos.priority > GROUP_RIDE_ALERT_META.help.priority);
  assert.equal(GROUP_RIDE_ALERT_META.fuel.channelId, 'wayline_group_ride_alerts');
  assert.equal(GROUP_RIDE_ALERT_META.break.channelId, 'wayline_group_ride_alerts');
  assert.equal(GROUP_RIDE_ALERT_META.help.channelId, 'wayline_group_ride_alerts');
  assert.equal(GROUP_RIDE_ALERT_META.sos.channelId, 'wayline_group_ride_sos');
});

test('selectFreshAlertLocation accepts recent valid fixes and drops stale, future, NaN, or out-of-range coordinates', () => {
  const now = Date.parse('2026-12-21T12:00:00.000Z');

  assert.deepEqual(selectFreshAlertLocation(makeLiveLocation(), now), {
    latitude: 37.7749,
    longitude: -122.4194,
    accuracyMeters: 8.5,
    capturedAtIso: new Date(now - 5_000).toISOString(),
  });

  // Too old
  assert.equal(
    selectFreshAlertLocation(
      makeLiveLocation({ capturedAtMs: now - GROUP_RIDE_ALERT_LOCATION_MAX_AGE_MS - 1_000 }),
      now
    ),
    null
  );

  // Far in the future
  assert.equal(
    selectFreshAlertLocation(makeLiveLocation({ capturedAtMs: now + 60_000 }), now),
    null
  );

  // Invalid values
  assert.equal(selectFreshAlertLocation(makeLiveLocation({ latitude: Number.NaN }), now), null);
  assert.equal(selectFreshAlertLocation(makeLiveLocation({ longitude: 185 }), now), null);
  assert.equal(selectFreshAlertLocation(makeLiveLocation({ accuracyMeters: -5 }), now), null);
  assert.equal(selectFreshAlertLocation(null, now), null);

  // Server clock offset keeps a slightly skewed fix accurate
  assert.ok(
    selectFreshAlertLocation(
      makeLiveLocation({ capturedAtMs: now - 125_000, serverClockOffsetMs: -10_000 }),
      now
    ) !== null
  );
});

test('normalizeGroupRideAlertRow validates ride isolation, coordinates, acknowledgements, and resolution', () => {
  const normalized = normalizeGroupRideAlertRow(
    {
      id: 'a-1',
      ride_id: 'ride-1',
      sender_user_id: 'u-1',
      sender_display_name: 'Sam',
      sender_username: 'sam',
      sender_role: 'sweep',
      alert_kind: 'sos',
      status: 'active',
      latitude: 37.78,
      longitude: -122.41,
      accuracy_m: 12,
      location_captured_at: '2026-12-21T12:00:00.000Z',
      acknowledgement_count: 1,
      acknowledged_by_me: true,
      acknowledgements: [
        { user_id: 'u-2', display_name: 'Leader', acknowledged_at: '2026-12-21T12:00:10.000Z' },
      ],
      created_at: '2026-12-21T12:00:00.000Z',
      updated_at: '2026-12-21T12:00:10.000Z',
      server_now: '2026-12-21T12:00:12.000Z',
    },
    'ride-1',
    Date.parse('2026-12-21T12:00:12.000Z')
  );

  assert.ok(normalized);
  assert.equal(normalized.kind, 'sos');
  assert.equal(normalized.senderRole, 'sweep');
  assert.equal(normalized.acknowledgedByMe, true);
  assert.equal(normalized.acknowledgementCount, 1);
  assert.equal(normalized.location?.latitude, 37.78);

  // Cross-ride rejected
  assert.equal(
    normalizeGroupRideAlertRow(
      { id: 'a-2', ride_id: 'ride-2', sender_user_id: 'u-1', alert_kind: 'fuel', created_at: '2026-12-21T12:00:00.000Z' },
      'ride-1'
    ),
    null
  );

  // Unknown kind rejected
  assert.equal(
    normalizeGroupRideAlertRow(
      { id: 'a-3', ride_id: 'ride-1', sender_user_id: 'u-1', alert_kind: 'ping', created_at: '2026-12-21T12:00:00.000Z' },
      'ride-1'
    ),
    null
  );

  // Partial or invalid coordinates stripped cleanly without rejecting the alert
  const stripped = normalizeGroupRideAlertRow(
    {
      id: 'a-4',
      ride_id: 'ride-1',
      sender_user_id: 'u-1',
      alert_kind: 'break',
      latitude: 37.78,
      longitude: null,
      created_at: '2026-12-21T12:00:00.000Z',
    },
    'ride-1'
  );
  assert.ok(stripped);
  assert.equal(stripped.location, null);
});

test('mergeGroupRideAlerts deduplicates by ID, prefers newer updates, and ignores other rides', () => {
  const t0 = Date.parse('2026-12-21T12:00:00.000Z');
  const existing = [
    makeAlert({ id: 'a-1', kind: 'sos', updatedAtMs: t0, acknowledgementCount: 0 }),
  ];
  const incoming = [
    makeAlert({ id: 'a-1', kind: 'sos', updatedAtMs: t0 - 5_000, acknowledgementCount: 5 }), // stale ignored
    makeAlert({ id: 'a-1', kind: 'sos', updatedAtMs: t0, acknowledgementCount: 1, acknowledgedByMe: true }), // richer tie wins
    makeAlert({ id: 'a-2', rideId: 'ride-other', kind: 'fuel', createdAtMs: t0 + 10_000 }), // cross-ride ignored
    makeAlert({ id: 'a-3', kind: 'help', createdAtMs: t0 + 5_000, updatedAtMs: t0 + 5_000 }),
  ];

  const merged = mergeGroupRideAlerts(existing, incoming, 'ride-1');
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'a-3');
  assert.equal(merged[1].id, 'a-1');
  assert.equal(merged[1].acknowledgementCount, 1);
  assert.equal(merged[1].acknowledgedByMe, true);
});

test('acknowledgement and SOS resolution permissions stay strictly separated', () => {
  const ride = { status: 'active' as const, leaderUserId: 'leader-1', sweepUserId: 'sweep-1' };
  const sos = makeAlert({ id: 'sos-1', kind: 'sos', senderUserId: 'rider-1' });
  const fuel = makeAlert({ id: 'fuel-1', kind: 'fuel', senderUserId: 'rider-1' });

  // Sender cannot acknowledge own alert; recipient can
  assert.equal(canAcknowledgeGroupRideAlert(sos, 'rider-1', 'active'), false);
  assert.equal(canAcknowledgeGroupRideAlert(sos, 'leader-1', 'active'), true);
  assert.equal(canAcknowledgeGroupRideAlert({ ...sos, acknowledgedByMe: true }, 'leader-1', 'active'), false);
  assert.equal(canAcknowledgeGroupRideAlert(sos, 'leader-1', 'completed'), false);

  // Only sender, leader, or sweep can resolve active SOS; never non-SOS
  assert.equal(canResolveGroupRideSos(sos, 'rider-1', ride), true);
  assert.equal(canResolveGroupRideSos(sos, 'leader-1', ride), true);
  assert.equal(canResolveGroupRideSos(sos, 'sweep-1', ride), true);
  assert.equal(canResolveGroupRideSos(sos, 'rider-2', ride), false);
  assert.equal(canResolveGroupRideSos(fuel, 'leader-1', ride), false);
  assert.equal(canResolveGroupRideSos({ ...sos, status: 'resolved' }, 'leader-1', ride), false);
  assert.equal(canResolveGroupRideSos(sos, 'leader-1', { ...ride, status: 'completed' }), false);
});

test('selectIncomingAlertBanners orders by priority, keeps own active SOS visible, and dismissal is local-only', () => {
  const t0 = Date.parse('2026-12-21T12:00:00.000Z');
  const fuel = makeAlert({ id: 'fuel-1', kind: 'fuel', senderUserId: 'other', createdAtMs: t0 + 3_000 });
  const help = makeAlert({ id: 'help-1', kind: 'help', senderUserId: 'other', createdAtMs: t0 + 2_000 });
  const ownSos = makeAlert({ id: 'sos-own', kind: 'sos', senderUserId: 'me', createdAtMs: t0 + 1_000 });
  const ownFuel = makeAlert({ id: 'fuel-own', kind: 'fuel', senderUserId: 'me', createdAtMs: t0 + 4_000 });
  const resolvedSos = makeAlert({ id: 'sos-done', kind: 'sos', status: 'resolved', senderUserId: 'other', createdAtMs: t0 + 5_000 });

  const banners = selectIncomingAlertBanners(
    [fuel, help, ownSos, ownFuel, resolvedSos],
    'me',
    new Set(['help-1'])
  );
  assert.deepEqual(
    banners.map((item) => item.id),
    ['sos-own', 'fuel-1']
  );

  // Deep-linked focused alert surfaces even if previously dismissed locally
  const focused = selectIncomingAlertBanners(
    [fuel, help, ownSos],
    'me',
    new Set(['help-1']),
    'help-1'
  );
  assert.ok(focused.some((item) => item.id === 'help-1'));
});

test('getAlertRemainingCooldownMs enforces differentiated duplicate cooldowns', () => {
  const now = 100_000;
  assert.equal(getAlertRemainingCooldownMs({ fuel: now - 4_000 }, 'fuel', now), 6_000);
  assert.equal(getAlertRemainingCooldownMs({ sos: now - 4_000 }, 'sos', now), 1_000);
  assert.equal(getAlertRemainingCooldownMs({ sos: now - 6_000 }, 'sos', now), 0);
});
