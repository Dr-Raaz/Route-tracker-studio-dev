import test from 'node:test';
import assert from 'node:assert/strict';
import type { GpsSample } from '../types/gps';
import {
  composeSharedLocationErrorMessages,
  computeMaxAcceptedAtMs,
  createPublishSampleTrackerState,
  deriveSharedLocationOverlayNotice,
  evaluatePublishSample,
  INITIAL_SHARED_LOCATION_DIAGNOSTICS,
  recordPublishedSample,
  shouldPollPauseStates,
  shouldPollSharedLocationViewer,
  shouldPublishSharedLocation,
} from './sharedLocationLogic';

const BASE_NOW = 1_800_000_000_000;

function makeSample(timestamp: number, overrides: Partial<GpsSample> = {}): GpsSample {
  return {
    latitude: 59.9139,
    longitude: 10.7522,
    timestamp,
    accuracy: 10,
    altitude: null,
    speed: 1.5,
    heading: 90,
    ...overrides,
  };
}

test('clamps +20s slightly future fix to wall-clock now so subsequent real-time samples continue publishing', () => {
  const tracker = createPublishSampleTrackerState();

  const futureFix = makeSample(BASE_NOW + 20_000, { latitude: 59.914 });
  const firstDecision = evaluatePublishSample(tracker, futureFix, BASE_NOW);
  assert.equal(firstDecision.kind, 'publish');
  assert.equal(firstDecision.normalizedSample.timestamp, BASE_NOW);
  assert.equal(firstDecision.capturedAtIso, new Date(BASE_NOW).toISOString());

  recordPublishedSample(tracker, futureFix, firstDecision.normalizedSample, BASE_NOW);

  // Duplicate delivery of the exact same +20s raw timestamp 5s later is dropped cleanly
  const dupDecision = evaluatePublishSample(tracker, futureFix, BASE_NOW + 5_000);
  assert.deepEqual(dupDecision, { kind: 'drop', reason: 'duplicate_ahead' });

  // A normal real-time GPS fix arriving 5s later (timestamp = BASE_NOW + 5_000 < BASE_NOW + 20_000 raw!)
  // is accepted because the ahead sample was clamped to BASE_NOW.
  const realtimeFix = makeSample(BASE_NOW + 5_000, { latitude: 59.915 });
  const secondDecision = evaluatePublishSample(tracker, realtimeFix, BASE_NOW + 5_000);
  assert.equal(secondDecision.kind, 'publish');
  assert.equal(secondDecision.normalizedSample.timestamp, BASE_NOW + 5_000);
});

test('preserves +30s future and -120s stale validation thresholds, throttling, and non-monotonic checks', () => {
  const tracker = createPublishSampleTrackerState();

  const tooFarFuture = makeSample(BASE_NOW + 30_001);
  const futureErr = evaluatePublishSample(tracker, tooFarFuture, BASE_NOW);
  assert.equal(futureErr.kind, 'invalid');
  assert.match(futureErr.error, /ahead of device time/i);

  const stale = makeSample(BASE_NOW - 120_001);
  const staleErr = evaluatePublishSample(tracker, stale, BASE_NOW);
  assert.equal(staleErr.kind, 'invalid');
  assert.match(staleErr.error, /stale/i);

  const validFirst = makeSample(BASE_NOW - 1_000);
  const d1 = evaluatePublishSample(tracker, validFirst, BASE_NOW);
  assert.equal(d1.kind, 'publish');
  recordPublishedSample(tracker, validFirst, d1.normalizedSample, BASE_NOW);

  // Out-of-order / duplicate timestamp rejected
  const olderFix = makeSample(BASE_NOW - 1_000);
  assert.deepEqual(evaluatePublishSample(tracker, olderFix, BASE_NOW + 6_000), {
    kind: 'drop',
    reason: 'non_monotonic',
  });

  // Throttled under 5000ms even with newer sample timestamp
  const fastFix = makeSample(BASE_NOW + 2_000);
  assert.deepEqual(evaluatePublishSample(tracker, fastFix, BASE_NOW + 4_999), {
    kind: 'drop',
    reason: 'throttled',
  });

  // Accepted once >= 5000ms elapsed
  const d2 = evaluatePublishSample(tracker, fastFix, BASE_NOW + 5_000);
  assert.equal(d2.kind, 'publish');
});

test('aligns live post-activation fixes under client-behind-server clock skew to acceptedAt while dropping stale pre-acceptance cached fixes', () => {
  const tracker = createPublishSampleTrackerState();
  // Server acceptedAt is 20 seconds ahead of device clock
  const serverAcceptedAtMs = BASE_NOW + 20_000;
  const watchActivatedAtMs = BASE_NOW;

  // Stale cached fix captured 30s before watch started is rejected cleanly
  const staleCached = makeSample(BASE_NOW - 30_000);
  assert.deepEqual(
    evaluatePublishSample(tracker, staleCached, BASE_NOW + 500, {
      minAcceptedAtMs: serverAcceptedAtMs,
      watchActivatedAtMs,
    }),
    { kind: 'drop', reason: 'pre_acceptance_cached' }
  );

  // Fresh live fix produced right as watch started (local clock behind server clock) is aligned to server acceptedAt
  const liveSkewed1 = makeSample(BASE_NOW + 1_000);
  const d1 = evaluatePublishSample(tracker, liveSkewed1, BASE_NOW + 1_000, {
    minAcceptedAtMs: serverAcceptedAtMs,
    watchActivatedAtMs,
  });
  assert.equal(d1.kind, 'publish');
  assert.equal(d1.normalizedSample.timestamp, serverAcceptedAtMs);
  recordPublishedSample(tracker, liveSkewed1, d1.normalizedSample, BASE_NOW + 1_000);

  // Subsequent stationary heartbeat 5s later (still < serverAcceptedAtMs locally) advances monotonically
  const liveSkewed2 = makeSample(BASE_NOW + 6_000);
  const d2 = evaluatePublishSample(tracker, liveSkewed2, BASE_NOW + 6_000, {
    minAcceptedAtMs: serverAcceptedAtMs,
    watchActivatedAtMs,
  });
  assert.equal(d2.kind, 'publish');
  assert.equal(d2.normalizedSample.timestamp, serverAcceptedAtMs + 5_000);
});

test('computeMaxAcceptedAtMs picks latest valid session acceptance timestamp', () => {
  assert.equal(computeMaxAcceptedAtMs([{ acceptedAt: null }]), undefined);
  assert.equal(
    computeMaxAcceptedAtMs([
      { acceptedAt: '2026-11-30T10:00:00.000Z' },
      { acceptedAt: '2026-11-30T10:05:30.000Z' },
      { acceptedAt: null },
    ]),
    Date.parse('2026-11-30T10:05:30.000Z')
  );
});

test('viewer polling is gated to open visible map while publishing remains active independently', () => {
  // User switched tab away from chat/map (refreshEnabled: false), active unpaused session exists
  assert.equal(
    shouldPollSharedLocationViewer({ refreshEnabled: false, isPageVisible: true, hasActiveSession: true }),
    false
  );
  assert.equal(
    shouldPollPauseStates({ refreshEnabled: false, isPageVisible: true, publishableSessionCount: 1 }),
    false
  );
  assert.equal(
    shouldPublishSharedLocation({ hasCurrentUser: true, unpausedSessionCount: 1 }),
    true
  );

  // Page hidden in background
  assert.equal(
    shouldPollSharedLocationViewer({ refreshEnabled: true, isPageVisible: false, hasActiveSession: true }),
    false
  );
  assert.equal(
    shouldPollPauseStates({ refreshEnabled: true, isPageVisible: false, publishableSessionCount: 1 }),
    false
  );

  // Shared map open & visible -> viewer and pause polling enabled
  assert.equal(
    shouldPollSharedLocationViewer({ refreshEnabled: true, isPageVisible: true, hasActiveSession: true }),
    true
  );
  assert.equal(
    shouldPollPauseStates({ refreshEnabled: true, isPageVisible: true, publishableSessionCount: 1 }),
    true
  );

  // Own location paused -> stop publishing
  assert.equal(
    shouldPublishSharedLocation({ hasCurrentUser: true, unpausedSessionCount: 0 }),
    false
  );
});

test('composeSharedLocationErrorMessages surfaces distinct GPS, publish, retrieval, and pause failures without masking', () => {
  const combined = composeSharedLocationErrorMessages({
    gpsError: null,
    publishError: {
      message: 'Location sharing hit a server database function error.',
      diagnosticTag: 'publish_live_location · 42702',
    },
    retrievalError: {
      message: 'Location sharing setup is incomplete on the server.',
      diagnosticTag: 'get_live_locations · PGRST202',
    },
    pauseError: {
      message: 'Location sharing setup is incomplete on the server.',
      diagnosticTag: 'get_location_share_pause_states · PGRST202',
    },
  });

  assert.ok(combined);
  assert.match(combined, /publish_live_location · 42702/);
  assert.match(combined, /get_live_locations · PGRST202/);
  assert.match(combined, /get_location_share_pause_states · PGRST202/);

  assert.equal(
    composeSharedLocationErrorMessages({
      gpsError: null,
      publishError: null,
      retrievalError: null,
      pauseError: null,
    }),
    null
  );
});

test('deriveSharedLocationOverlayNotice distinguishes upload error, retrieval error, and clean empty rows', () => {
  const uploadFailed = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'granted',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'active',
      publishStage: 'failed',
      publishError: {
        message: 'Location sharing hit a server database function error.',
        diagnosticTag: 'publish_live_location · 42702',
      },
      retrievalStage: 'empty',
      hasCompletedInitialRead: true,
    },
  });
  assert.equal(uploadFailed.tone, 'error');
  assert.equal(uploadFailed.title, 'Could not upload your location');
  assert.match(uploadFailed.description, /publish_live_location · 42702/);

  const uploadRetrying = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'granted',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'active',
      publishStage: 'failed',
      publishRetrying: true,
      publishError: {
        message: 'Offline — live location updates will resume when connection returns.',
        diagnosticTag: 'native · publish',
      },
      retrievalStage: 'empty',
      hasCompletedInitialRead: true,
    },
  });
  assert.equal(uploadRetrying.tone, 'error');
  assert.equal(uploadRetrying.title, 'Retrying location upload');
  assert.match(uploadRetrying.description, /Offline/);

  const readFailed = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'granted',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'active',
      publishStage: 'succeeded',
      retrievalStage: 'failed',
      retrievalError: {
        message: 'The location-sharing server returned an internal error.',
        diagnosticTag: 'get_live_locations · HTTP 500',
      },
      hasCompletedInitialRead: false,
    },
  });
  assert.equal(readFailed.tone, 'error');
  assert.equal(readFailed.title, 'Could not load shared locations');
  assert.match(readFailed.description, /get_live_locations · HTTP 500/);

  const cleanEmpty = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'granted',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'active',
      publishStage: 'succeeded',
      retrievalStage: 'empty',
      hasCompletedInitialRead: true,
    },
  });
  assert.equal(cleanEmpty.tone, 'waiting');
  assert.equal(cleanEmpty.title, 'Waiting for locations');
  assert.match(cleanEmpty.description, /Your location uploaded; waiting for your friend/i);
  assert.match(cleanEmpty.description, /Server returned no published coordinates/i);

  const locationServicesOff = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'granted',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'location_services_disabled',
      hasCompletedInitialRead: true,
    },
  });
  assert.equal(locationServicesOff.tone, 'error');
  assert.equal(locationServicesOff.title, 'Location services are off');

  const signalLost = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'granted',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'signal_unavailable',
      gpsError: { message: 'Waiting for GPS signal.', diagnosticTag: 'native · gps' },
      hasCompletedInitialRead: true,
    },
  });
  assert.equal(signalLost.tone, 'error');
  assert.equal(signalLost.title, 'GPS location unavailable');

  const approximateAllowed = deriveSharedLocationOverlayNotice({
    isLoading: false,
    isOwnLocationPaused: false,
    permissionStatus: 'approximate',
    diagnostics: {
      ...INITIAL_SHARED_LOCATION_DIAGNOSTICS,
      gpsStage: 'active',
      publishStage: 'succeeded',
      retrievalStage: 'empty',
      hasCompletedInitialRead: true,
    },
  });
  assert.equal(approximateAllowed.tone, 'waiting');
});
