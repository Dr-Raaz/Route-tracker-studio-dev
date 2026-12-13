import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyNativeRotatedCredentialsToSupabase,
  createNotificationPauseSyncCoordinator,
  createSerializedAsyncQueue,
  deriveNotificationStoppedChatSessionIds,
  ensureNativeShareLocationPermission,
  evaluateNativeChatStatusEvent,
  extractJwtClaims,
  mapNativeStartErrorToChatState,
  mapNativeStartErrorToFamilyState,
  mapNativeStatusToChatDiagnostics,
  mapNativeStatusToFamilyState,
  resolveNativeSupabaseCredentials,
  shouldAcceptIncomingJwt,
  shouldStartNativeChatLiveShare,
  shouldStartNativeFamilyLiveShare,
  syncNativeCredentialsToSupabase,
  syncSupabaseAuthEventToNative,
} from './nativeLiveShareLogic';
import type {
  WaylineLiveShareStatusSnapshot,
  WaylinePermissionStatus,
} from '../services/gps/WaylineTrackingPlugin';

function makeStatus(overrides: Partial<WaylineLiveShareStatusSnapshot> = {}): WaylineLiveShareStatusSnapshot {
  return {
    gpsStage: 'idle',
    gpsError: null,
    locationAvailable: true,
    chatSessionCount: 0,
    chatPublishStage: 'idle',
    chatLastPublishedAt: null,
    chatError: null,
    familyEnabled: false,
    familyPublishStage: 'idle',
    familyLastPublishedAt: null,
    familyError: null,
    ...overrides,
  };
}

function makePerm(overrides: Partial<WaylinePermissionStatus> = {}): WaylinePermissionStatus {
  return {
    fineLocation: 'granted',
    coarseLocation: 'granted',
    locationGranted: true,
    notifications: 'granted',
    notificationsRequiredByPlatform: true,
    locationServicesEnabled: true,
    ...overrides,
  };
}

test('createSerializedAsyncQueue executes start/stop transitions strictly in FIFO order', async () => {
  const queue = createSerializedAsyncQueue();
  const trace: string[] = [];

  const first = queue.enqueue(async () => {
    trace.push('stop:begin');
    await new Promise((r) => setTimeout(r, 25));
    trace.push('stop:end');
  });

  const second = queue.enqueue(async () => {
    trace.push('start:begin');
    await new Promise((r) => setTimeout(r, 5));
    trace.push('start:end');
  });

  await Promise.all([first, second]);
  assert.deepEqual(trace, ['stop:begin', 'stop:end', 'start:begin', 'start:end']);
});

test('resolveNativeSupabaseCredentials restores rotated native tokens before falling back to WebView session', async () => {
  const setSessionCalls: Array<{ access_token: string; refresh_token: string }> = [];
  const client = {
    auth: {
      async getSession() {
        return {
          data: {
            session: {
              access_token: 'webview-old-access',
              refresh_token: 'webview-old-refresh',
            },
          },
        } as never;
      },
      async setSession(params: { access_token: string; refresh_token: string }) {
        setSessionCalls.push(params);
        return {
          data: {
            session: {
              access_token: params.access_token,
              refresh_token: params.refresh_token,
            },
          },
          error: null,
        } as never;
      },
    },
  };

  const resolved = await resolveNativeSupabaseCredentials({
    client,
    plugin: {
      async getLiveSharingCredentials() {
        return {
          available: true,
          accessToken: 'native-rotated-access',
          refreshToken: 'native-rotated-refresh',
        };
      },
    },
    supabaseUrl: ' https://example.supabase.co ',
    publishableKey: ' sb_publishable_test ',
  });

  assert.equal(setSessionCalls.length, 1);
  assert.equal(setSessionCalls[0].access_token, 'native-rotated-access');
  assert.equal(resolved.supabaseUrl, 'https://example.supabase.co');
  assert.equal(resolved.publishableKey, 'sb_publishable_test');
  assert.equal(resolved.accessToken, 'native-rotated-access');
  assert.equal(resolved.refreshToken, 'native-rotated-refresh');
});

test('ensureNativeShareLocationPermission prompts only when promptable and does not prompt when denied', async () => {
  const promptCalls: string[][] = [];
  const grantedAfterPrompt = await ensureNativeShareLocationPermission({
    async checkPermissions() {
      return makePerm({
        fineLocation: 'prompt',
        coarseLocation: 'prompt',
        locationGranted: false,
      });
    },
    async requestPermissions(options) {
      promptCalls.push([...(options?.permissions ?? [])]);
      return makePerm({
        fineLocation: 'granted',
        coarseLocation: 'granted',
        locationGranted: true,
      });
    },
  });
  assert.deepEqual(promptCalls, [['location', 'notifications']]);
  assert.equal(grantedAfterPrompt.granted, true);
  assert.equal(grantedAfterPrompt.status, 'granted');

  let deniedPromptCalled = false;
  const blocked = await ensureNativeShareLocationPermission({
    async checkPermissions() {
      return makePerm({
        fineLocation: 'denied',
        coarseLocation: 'denied',
        locationGranted: false,
      });
    },
    async requestPermissions() {
      deniedPromptCalled = true;
      return makePerm();
    },
  });
  assert.equal(deniedPromptCalled, false);
  assert.equal(blocked.granted, false);
  assert.equal(blocked.status, 'denied');
});

test('mapNativeStatusToChatDiagnostics and mapNativeStatusToFamilyState surface real native stages without fake success', () => {
  const waiting = mapNativeStatusToChatDiagnostics({
    snapshot: makeStatus({
      gpsStage: 'acquiring',
      chatSessionCount: 1,
      chatPublishStage: 'waiting_for_gps',
    }),
    hasActiveSessions: true,
    hasUnpausedSessions: true,
  });
  assert.equal(waiting.gpsStage, 'acquiring');
  assert.equal(waiting.publishStage, 'waiting_for_gps');

  const succeededChatFailedFamily = makeStatus({
    gpsStage: 'active',
    chatSessionCount: 1,
    chatPublishStage: 'succeeded',
    chatLastPublishedAt: '2026-12-10T10:00:00.000Z',
    familyEnabled: true,
    familyPublishStage: 'failed',
    familyError: 'Offline — Family location updates will resume when connection returns.',
  });

  const chatMapped = mapNativeStatusToChatDiagnostics({
    snapshot: succeededChatFailedFamily,
    hasActiveSessions: true,
    hasUnpausedSessions: true,
  });
  assert.equal(chatMapped.gpsStage, 'active');
  assert.equal(chatMapped.publishStage, 'succeeded');
  assert.equal(chatMapped.publishError, null);

  const familyMapped = mapNativeStatusToFamilyState({
    snapshot: succeededChatFailedFamily,
    hasActiveFamilyShare: true,
  });
  assert.equal(familyMapped.publisherGpsStage, 'active');
  assert.match(familyMapped.publisherError ?? '', /Offline/);
});

test('applyNativeRotatedCredentialsToSupabase deduplicates identical tokens and syncSupabaseAuthEventToNative propagates refresh and sign-out', async () => {
  let setCount = 0;
  let currentToken = 'acc-1';
  const client = {
    auth: {
      async getSession() {
        return { data: { session: { access_token: currentToken } } } as never;
      },
      async setSession(params: { access_token: string; refresh_token: string }) {
        setCount += 1;
        currentToken = params.access_token;
        return { error: null } as never;
      },
    },
  };

  assert.equal(
    await applyNativeRotatedCredentialsToSupabase({
      client,
      credentials: { accessToken: 'acc-1', refreshToken: 'ref-1' },
    }),
    false
  );
  assert.equal(setCount, 0);

  assert.equal(
    await applyNativeRotatedCredentialsToSupabase({
      client,
      credentials: { accessToken: 'acc-2', refreshToken: 'ref-2' },
    }),
    true
  );
  assert.equal(setCount, 1);

  const updatedCalls: Array<{ accessToken: string; refreshToken: string }> = [];
  let clearedCount = 0;
  const plugin = {
    async updateLiveSharingAuth(opts: { accessToken: string; refreshToken: string }) {
      updatedCalls.push({ accessToken: opts.accessToken, refreshToken: opts.refreshToken });
      return { updated: true };
    },
    async clearLiveSharingAuth() {
      clearedCount += 1;
      return { cleared: true };
    },
  };

  await syncSupabaseAuthEventToNative({
    event: 'TOKEN_REFRESHED',
    session: { access_token: 'acc-3', refresh_token: 'ref-3' } as never,
    plugin,
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'pk_test',
  });
  assert.deepEqual(updatedCalls, [{ accessToken: 'acc-3', refreshToken: 'ref-3' }]);

  await syncSupabaseAuthEventToNative({
    event: 'SIGNED_OUT',
    session: null,
    plugin,
  });
  assert.equal(clearedCount, 1);
});

function makeFakeJwt(claims: { sub?: string; exp?: number; iat?: number }): string {
  const b64Url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64Url({ alg: 'HS256', typ: 'JWT' })}.${b64Url(claims)}.sig`;
}

test('extractJwtClaims and shouldAcceptIncomingJwt prevent stale downgrades and cross-user overwrites', () => {
  const userAOld = makeFakeJwt({ sub: 'user-a', exp: 2000, iat: 1000 });
  const userAOlder = makeFakeJwt({ sub: 'user-a', exp: 1500, iat: 900 });
  const userANewer = makeFakeJwt({ sub: 'user-a', exp: 3000, iat: 1500 });
  const userBNewer = makeFakeJwt({ sub: 'user-b', exp: 5000, iat: 2000 });

  assert.deepEqual(extractJwtClaims(userAOld), {
    subject: 'user-a',
    expiresAtMs: 2_000_000,
    issuedAtMs: 1_000_000,
  });
  assert.equal(extractJwtClaims('not-a-jwt'), null);

  assert.equal(shouldAcceptIncomingJwt(userAOld, userAOld), false);
  assert.equal(shouldAcceptIncomingJwt(userAOld, userAOlder), false);
  assert.equal(shouldAcceptIncomingJwt(userAOld, userANewer), true);
  assert.equal(shouldAcceptIncomingJwt(userAOld, userBNewer, { rejectDifferentUser: true }), false);
  assert.equal(shouldAcceptIncomingJwt(userAOld, userBNewer, { rejectDifferentUser: false }), true);
  assert.equal(shouldAcceptIncomingJwt(undefined, userAOlder, { rejectDifferentUser: true }), true);
});

test('applyNativeRotatedCredentialsToSupabase and resolveNativeSupabaseCredentials guard active/newer/user-matched sessions and syncNativeCredentialsToSupabase pulls native tokens', async () => {
  const userAOld = makeFakeJwt({ sub: 'user-a', exp: 2000, iat: 1000 });
  const userANewer = makeFakeJwt({ sub: 'user-a', exp: 3000, iat: 1500 });
  const userAOlder = makeFakeJwt({ sub: 'user-a', exp: 1500, iat: 900 });
  const userBOther = makeFakeJwt({ sub: 'user-b', exp: 5000, iat: 2000 });

  let setSessionCount = 0;
  let currentSession: { access_token: string; refresh_token: string } | null = null;
  const client = {
    auth: {
      async getSession() {
        return { data: { session: currentSession } } as never;
      },
      async setSession(params: { access_token: string; refresh_token: string }) {
        setSessionCount += 1;
        currentSession = params;
        return { data: { session: currentSession }, error: null } as never;
      },
    },
  };

  // Signed-out WebView must not silently adopt rotated native tokens on background resume/listener
  assert.equal(
    await applyNativeRotatedCredentialsToSupabase({
      client,
      credentials: { accessToken: userANewer, refreshToken: 'ref-new' },
    }),
    false
  );
  assert.equal(setSessionCount, 0);

  // Active user-a session ignores older JWT and different user-b JWT
  currentSession = { access_token: userAOld, refresh_token: 'ref-mid' };
  assert.equal(
    await applyNativeRotatedCredentialsToSupabase({
      client,
      credentials: { accessToken: userAOlder, refreshToken: 'ref-old' },
    }),
    false
  );
  assert.equal(
    await applyNativeRotatedCredentialsToSupabase({
      client,
      credentials: { accessToken: userBOther, refreshToken: 'ref-b' },
    }),
    false
  );
  assert.equal(setSessionCount, 0);

  // syncNativeCredentialsToSupabase ignores unavailable native creds, then applies newer user-a JWT
  assert.equal(
    await syncNativeCredentialsToSupabase({
      client,
      plugin: { async getLiveSharingCredentials() { return { available: false }; } },
    }),
    false
  );
  assert.equal(
    await syncNativeCredentialsToSupabase({
      client,
      plugin: {
        async getLiveSharingCredentials() {
          return { available: true, accessToken: userANewer, refreshToken: 'ref-new' };
        },
      },
    }),
    true
  );
  assert.equal(setSessionCount, 1);
  assert.equal(currentSession?.access_token, userANewer);

  // resolveNativeSupabaseCredentials never overwrites newer user-a WebView token with older/other-user native creds
  const resolved = await resolveNativeSupabaseCredentials({
    client,
    plugin: {
      async getLiveSharingCredentials() {
        return { available: true, accessToken: userBOther, refreshToken: 'ref-b' };
      },
    },
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'pk_test',
  });
  assert.equal(resolved.accessToken, userANewer);
  assert.equal(setSessionCount, 1);
});

test('account-switching isolation prevents previous-user target transfer, clears orphaned creds, and blocks delayed previous-user callbacks', async () => {
  const userAOld = makeFakeJwt({ sub: 'user-a', exp: 2000, iat: 1000 });
  const userANewer = makeFakeJwt({ sub: 'user-a', exp: 3000, iat: 1500 });
  const userB = makeFakeJwt({ sub: 'user-b', exp: 4000, iat: 2000 });

  const calls: string[] = [];
  let clearedCount = 0;
  const plugin = {
    async updateLiveSharingAuth(opts: { accessToken: string }) {
      calls.push(`update:${extractJwtClaims(opts.accessToken)?.subject}`);
      return { updated: true };
    },
    async clearLiveSharingAuth() {
      clearedCount += 1;
      calls.push('clear');
      return { cleared: true };
    },
  };

  // 1. Same-user token refresh forwards updateLiveSharingAuth and preserves active sharing.
  await syncSupabaseAuthEventToNative({
    event: 'TOKEN_REFRESHED',
    session: {
      user: { id: 'user-a' },
      access_token: userANewer,
      refresh_token: 'ref-a-new',
    } as never,
    previousUserId: 'user-a',
    expectedUserId: 'user-a',
    plugin,
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'pk_test',
  });
  assert.deepEqual(calls, ['update:user-a']);
  assert.equal(clearedCount, 0);

  // 2. Different-user sign-in without prior clear purges native targets instead of updating auth onto old targets.
  calls.length = 0;
  clearedCount = 0;
  await syncSupabaseAuthEventToNative({
    event: 'SIGNED_IN',
    session: {
      user: { id: 'user-b' },
      access_token: userB,
      refresh_token: 'ref-b',
    } as never,
    previousUserId: 'user-a',
    expectedUserId: 'user-b',
    plugin,
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'pk_test',
  });
  assert.deepEqual(calls, ['clear']);
  assert.equal(clearedCount, 1);

  // 3. Delayed previous-user TOKEN_REFRESHED while user-b is active is ignored without touching native store.
  calls.length = 0;
  clearedCount = 0;
  await syncSupabaseAuthEventToNative({
    event: 'TOKEN_REFRESHED',
    session: {
      user: { id: 'user-a' },
      access_token: userANewer,
      refresh_token: 'ref-a-delayed',
    } as never,
    previousUserId: 'user-b',
    expectedUserId: 'user-b',
    plugin,
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'pk_test',
  });
  assert.deepEqual(calls, []);
  assert.equal(clearedCount, 0);

  // 4. Sign-out event (or isSigningOut) clears native auth and blocks delayed session updates.
  await syncSupabaseAuthEventToNative({
    event: 'TOKEN_REFRESHED',
    session: {
      user: { id: 'user-a' },
      access_token: userAOld,
      refresh_token: 'ref-a-old',
    } as never,
    isSigningOut: true,
    plugin,
  });
  assert.deepEqual(calls, ['clear']);

  // 5. Orphaned user-a native credentials for expected user-b are rejected and cleared by resolveNativeSupabaseCredentials and syncNativeCredentialsToSupabase.
  let nativeClearedOnSync = 0;
  let setSessionCalls = 0;
  const userBClient = {
    auth: {
      async getSession() {
        return {
          data: {
            session: {
              access_token: userB,
              refresh_token: 'ref-b',
            },
          },
        } as never;
      },
      async setSession() {
        setSessionCalls += 1;
        return { data: { session: null }, error: null } as never;
      },
    },
  };

  assert.equal(
    await syncNativeCredentialsToSupabase({
      client: userBClient,
      expectedUserId: 'user-b',
      plugin: {
        async getLiveSharingCredentials() {
          return { available: true, accessToken: userANewer, refreshToken: 'ref-a-new' };
        },
        async clearLiveSharingAuth() {
          nativeClearedOnSync += 1;
          return { cleared: true };
        },
      },
    }),
    false
  );
  assert.equal(nativeClearedOnSync, 1);
  assert.equal(setSessionCalls, 0);

  let nativeClearedOnResolve = 0;
  const resolvedUserB = await resolveNativeSupabaseCredentials({
    client: userBClient,
    expectedUserId: 'user-b',
    plugin: {
      async getLiveSharingCredentials() {
        return { available: true, accessToken: userANewer, refreshToken: 'ref-a-new' };
      },
      async clearLiveSharingAuth() {
        nativeClearedOnResolve += 1;
        return { cleared: true };
      },
    },
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'pk_test',
  });
  assert.equal(nativeClearedOnResolve, 1);
  assert.equal(resolvedUserB.accessToken, userB);
  assert.equal(setSessionCalls, 0);
});

test('mapNativeStatusToChatDiagnostics and mapNativeStatusToFamilyState separate location_services_disabled, notification-stopped pause, and upload errors while GPS is active', () => {
  const disabledChat = mapNativeStatusToChatDiagnostics({
    snapshot: makeStatus({
      gpsStage: 'location_services_disabled',
      gpsError: null,
      locationServicesEnabled: false,
      chatSessionCount: 1,
      chatPublishStage: 'waiting_for_gps',
    }),
    hasActiveSessions: true,
    hasUnpausedSessions: true,
  });
  assert.equal(disabledChat.gpsStage, 'location_services_disabled');
  assert.equal(disabledChat.gpsError?.diagnosticTag, 'gps · LOCATION_SERVICES_DISABLED');
  assert.match(disabledChat.gpsError?.message ?? '', /location services/i);

  const disabledFamily = mapNativeStatusToFamilyState({
    snapshot: makeStatus({
      gpsStage: 'location_services_disabled',
      gpsError: null,
      locationServicesEnabled: false,
      familyEnabled: true,
    }),
    hasActiveFamilyShare: true,
  });
  assert.equal(disabledFamily.publisherGpsStage, 'location_services_disabled');
  assert.match(disabledFamily.publisherError ?? '', /location services/i);

  // Notification stop marks paused rather than waiting_for_gps
  const stoppedByNotification = mapNativeStatusToChatDiagnostics({
    snapshot: makeStatus({
      gpsStage: 'idle',
      chatSessionCount: 0,
      chatStoppedByUser: true,
      chatStoppedSessionIds: ['sess-1'],
    }),
    hasActiveSessions: true,
    hasUnpausedSessions: true,
  });
  assert.equal(stoppedByNotification.gpsStage, 'idle');
  assert.equal(stoppedByNotification.publishStage, 'paused');
  assert.equal(stoppedByNotification.gpsError, null);

  // Active GPS with upload error keeps gpsStage === 'active' and clears gpsError
  const uploadFailed = mapNativeStatusToChatDiagnostics({
    snapshot: makeStatus({
      gpsStage: 'active',
      gpsError: 'stale message',
      chatSessionCount: 1,
      chatPublishStage: 'failed',
      chatError: 'Temporary server error',
    }),
    hasActiveSessions: true,
    hasUnpausedSessions: true,
  });
  assert.equal(uploadFailed.gpsStage, 'active');
  assert.equal(uploadFailed.gpsError, null);
  assert.equal(uploadFailed.publishStage, 'failed');
  assert.equal(uploadFailed.publishError?.message, 'Temporary server error');
});

test('deriveNotificationStoppedChatSessionIds and warm-resume start gating prevent duplicate starts while allowing recovery', () => {
  assert.deepEqual(
    deriveNotificationStoppedChatSessionIds(
      { chatStoppedByUser: true, chatStoppedSessionIds: [' s2 ', 's1', 's1', 'ended-s'] },
      ['s1', 's2']
    ),
    ['s1', 's2']
  );
  assert.deepEqual(
    deriveNotificationStoppedChatSessionIds(
      { chatStoppedByUser: false, chatStoppedSessionIds: ['s1'] },
      ['s1']
    ),
    []
  );

  // Chat healthy -> do NOT trigger redundant FGS restart
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s1'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({ gpsStage: 'active', chatSessionCount: 1 }),
      previouslyBlocked: false,
    }),
    false
  );

  // Chat recovering from permission grant or re-enabled Location services -> MUST start
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s1'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({ gpsStage: 'location_services_disabled', chatSessionCount: 1 }),
      previouslyBlocked: false,
    }),
    true
  );
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s1'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({ gpsStage: 'active', chatSessionCount: 1 }),
      previouslyBlocked: true,
    }),
    true
  );

  // Family healthy vs recovering
  assert.equal(
    shouldStartNativeFamilyLiveShare({
      hasActiveFamilyShare: true,
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({ gpsStage: 'active', familyEnabled: true }),
      previouslyBlocked: false,
    }),
    false
  );
  assert.equal(
    shouldStartNativeFamilyLiveShare({
      hasActiveFamilyShare: true,
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({ gpsStage: 'permission_denied', familyEnabled: false }),
      previouslyBlocked: false,
    }),
    true
  );
});

test('createNotificationPauseSyncCoordinator marks synced only after RPC success, deduplicates concurrent calls, retries after failure, and isolates user switches', async () => {
  const coordinator = createNotificationPauseSyncCoordinator('user-a');
  let failOnce = true;
  let attempts = 0;

  // 1. Offline/transient failure must NOT lock out retry
  const firstOutcome = await coordinator.syncSessionPause({
    userId: 'user-a',
    sessionId: 'chat-1',
    sync: async () => {
      attempts += 1;
      if (failOnce) {
        failOnce = false;
        throw new Error('network offline');
      }
    },
  });
  assert.equal(firstOutcome, 'failed');
  assert.equal(coordinator.isSynced('user-a', 'chat-1'), false);
  assert.equal(coordinator.isInFlight('user-a', 'chat-1'), false);

  // 2. Concurrent in-flight calls are deduplicated; retry after failure marks synced on success
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const pendingFirst = coordinator.syncSessionPause({
    userId: 'user-a',
    sessionId: 'chat-1',
    sync: async () => {
      attempts += 1;
      await gate;
    },
  });
  assert.equal(coordinator.isInFlight('user-a', 'chat-1'), true);
  const duplicateDuringFlight = await coordinator.syncSessionPause({
    userId: 'user-a',
    sessionId: 'chat-1',
    sync: async () => {
      attempts += 1;
    },
  });
  assert.equal(duplicateDuringFlight, 'in_flight');
  assert.equal(attempts, 2);

  releaseGate();
  assert.equal(await pendingFirst, 'synced');
  assert.equal(coordinator.isSynced('user-a', 'chat-1'), true);
  assert.equal(coordinator.isInFlight('user-a', 'chat-1'), false);

  // Subsequent trigger for already-synced session is a no-op
  assert.equal(
    await coordinator.syncSessionPause({
      userId: 'user-a',
      sessionId: 'chat-1',
      sync: async () => {
        attempts += 1;
      },
    }),
    'already_synced'
  );
  assert.equal(attempts, 2);

  // 3. Clearing session on explicit unpause allows future notification-stop syncs
  coordinator.clearSession('user-a', 'chat-1');
  assert.equal(coordinator.isSynced('user-a', 'chat-1'), false);

  // 4. Switching accounts while user-a RPC is in flight prevents stale synced marker for user-a/user-b
  let releaseUserARpc!: () => void;
  const userAGate = new Promise<void>((resolve) => {
    releaseUserARpc = resolve;
  });
  const staleInFlight = coordinator.syncSessionPause({
    userId: 'user-a',
    sessionId: 'chat-2',
    sync: () => userAGate,
  });
  coordinator.resetForUser('user-b');
  releaseUserARpc();
  assert.equal(await staleInFlight, 'stale_user');
  assert.equal(coordinator.isSynced('user-a', 'chat-2'), false);
  assert.equal(coordinator.isSynced('user-b', 'chat-2'), false);
});

test('evaluateNativeChatStatusEvent keeps partial restart active while unpaused session continues and pauses only when zero unpaused sessions remain', () => {
  // 1. Both sessions unpaused, notification stops both -> diagnostics pause cleanly
  const stoppedAll = evaluateNativeChatStatusEvent({
    snapshot: makeStatus({
      gpsStage: 'idle',
      chatSessionCount: 0,
      chatStoppedByUser: true,
      chatStoppedSessionIds: ['chat-a', 'chat-b'],
    }),
    hasActiveSessions: true,
    unpausedSessionIds: ['chat-a', 'chat-b'],
    newlyStoppedIds: ['chat-a', 'chat-b'],
  });
  assert.equal(stoppedAll.shouldUpdate, true);
  assert.equal(stoppedAll.gpsStage, 'idle');
  assert.equal(stoppedAll.publishStage, 'paused');
  assert.equal(stoppedAll.isPublishing, false);

  // 2. Chat A explicitly resumed while Chat B stays notification-stopped -> Chat A stays publishing/active
  const partialResumed = evaluateNativeChatStatusEvent({
    snapshot: makeStatus({
      gpsStage: 'active',
      chatSessionCount: 1,
      chatPublishStage: 'succeeded',
      chatStoppedByUser: true,
      chatStoppedSessionIds: ['chat-b'],
    }),
    hasActiveSessions: true,
    unpausedSessionIds: ['chat-a'],
    newlyStoppedIds: ['chat-b'],
  });
  assert.equal(partialResumed.shouldUpdate, true);
  assert.equal(partialResumed.gpsStage, 'active');
  assert.equal(partialResumed.publishStage, 'succeeded');
  assert.equal(partialResumed.isPublishing, true);

  // 3. Permission denied while partial restart is active still marks isPublishing = false
  const deniedWhilePartial = evaluateNativeChatStatusEvent({
    snapshot: makeStatus({
      gpsStage: 'permission_denied',
      gpsError: 'Permission missing',
      chatSessionCount: 1,
      chatPublishStage: 'failed',
      chatStoppedByUser: true,
      chatStoppedSessionIds: ['chat-b'],
    }),
    hasActiveSessions: true,
    unpausedSessionIds: ['chat-a'],
    newlyStoppedIds: ['chat-b'],
  });
  assert.equal(deniedWhilePartial.shouldUpdate, true);
  assert.equal(deniedWhilePartial.gpsStage, 'permission_denied');
  assert.equal(deniedWhilePartial.isPublishing, false);
});

test('shouldStartNativeChatLiveShare detects same-count session replacement and signal_unavailable loss while avoiding redundant restarts', () => {
  // Same count (1 === 1), different session ID via activeChatSessionIds -> must start
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s2'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({
        gpsStage: 'active',
        chatSessionCount: 1,
        activeChatSessionIds: ['s1'],
      }),
      previouslyBlocked: false,
    }),
    true
  );

  // Same count, different session ID via syncedSessionIds fallback when activeChatSessionIds absent -> must start
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s2'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({
        gpsStage: 'active',
        chatSessionCount: 1,
      }),
      previouslyBlocked: false,
      syncedSessionIds: ['s1'],
    }),
    true
  );

  // Matching session set while active -> do NOT restart
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s1', 's2'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({
        gpsStage: 'active',
        chatSessionCount: 2,
        activeChatSessionIds: ['s2', 's1'],
      }),
      previouslyBlocked: false,
    }),
    false
  );

  // Fatal signal_unavailable with chatSessionCount === 0 (provider died) -> trigger restart
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s1'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({
        gpsStage: 'signal_unavailable',
        chatSessionCount: 0,
      }),
      previouslyBlocked: false,
    }),
    true
  );

  // Transient signal_unavailable while chatSessionCount > 0 (service still alive waiting for GPS) -> do NOT restart
  assert.equal(
    shouldStartNativeChatLiveShare({
      sessionIds: ['s1'],
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({
        gpsStage: 'signal_unavailable',
        chatSessionCount: 1,
        activeChatSessionIds: ['s1'],
      }),
      previouslyBlocked: false,
    }),
    false
  );
});

test('mapNativeStartErrorToChatState and mapNativeStartErrorToFamilyState classify permission, Android 14+ FGS, and unavailable errors', () => {
  const chatPermErr = mapNativeStartErrorToChatState({
    code: 'PERMISSION_MISSING',
    message: 'Location permission missing',
  });
  assert.equal(chatPermErr.isPublishing, false);
  assert.equal(chatPermErr.permissionStatusUpdate, 'denied');
  assert.equal(chatPermErr.gpsStage, 'permission_denied');
  assert.equal(chatPermErr.publishStage, 'failed');
  assert.equal(chatPermErr.publishRetrying, false);

  const chatFgsErr = mapNativeStartErrorToChatState({
    code: 'FOREGROUND_START_NOT_ALLOWED',
    message: 'FGS blocked from background',
  });
  assert.equal(chatFgsErr.isPublishing, false);
  assert.equal(chatFgsErr.gpsStage, 'idle');
  assert.equal(chatFgsErr.publishStage, 'failed');
  assert.equal(chatFgsErr.publishError?.diagnosticTag, 'native · FOREGROUND_START_NOT_ALLOWED');
  assert.equal(chatFgsErr.publishRetrying, false);

  const chatGenericErr = mapNativeStartErrorToChatState({
    code: 'SERVICE_START_FAILED',
    message: 'Could not bind service',
  });
  assert.equal(chatGenericErr.gpsStage, 'signal_unavailable');
  assert.equal(chatGenericErr.publishError?.diagnosticTag, 'native · SERVICE_START_FAILED');

  const familyPermErr = mapNativeStartErrorToFamilyState(
    { code: 'PERMISSION_MISSING', message: 'Missing' },
    'Fallback'
  );
  assert.equal(familyPermErr.isPublishing, false);
  assert.equal(familyPermErr.permissionStatusUpdate, 'denied');
  assert.equal(familyPermErr.publisherGpsStage, 'permission_denied');
  assert.equal(familyPermErr.publisherRetrying, false);

  const familyFgsErr = mapNativeStartErrorToFamilyState(
    { code: 'FOREGROUND_START_NOT_ALLOWED', message: 'Open app first' },
    'Fallback'
  );
  assert.equal(familyFgsErr.publisherGpsStage, 'idle');
  assert.equal(familyFgsErr.publisherError, 'Open app first');

  const familyFallbackErr = mapNativeStartErrorToFamilyState(
    { code: 'UNAVAILABLE', message: 'Plugin unavailable' },
    'Could not start Family updates'
  );
  assert.equal(familyFallbackErr.publisherGpsStage, 'signal_unavailable');
  assert.equal(familyFallbackErr.publisherError, 'Could not start Family updates');
});

test('mapNativeStatusToChatDiagnostics, evaluateNativeChatStatusEvent, and mapNativeStatusToFamilyState handle retrying, terminal failures, and family revocation', () => {
  const retryingChat = evaluateNativeChatStatusEvent({
    snapshot: makeStatus({
      gpsStage: 'active',
      chatSessionCount: 1,
      activeChatSessionIds: ['chat-1'],
      chatPublishStage: 'failed',
      chatRetrying: true,
      chatError: 'Offline — live location updates will resume when connection returns.',
    }),
    hasActiveSessions: true,
    unpausedSessionIds: ['chat-1'],
    newlyStoppedIds: [],
  });
  assert.equal(retryingChat.publishStage, 'failed');
  assert.equal(retryingChat.publishRetrying, true);
  assert.equal(retryingChat.isPublishing, true);

  const terminalChat = evaluateNativeChatStatusEvent({
    snapshot: makeStatus({
      gpsStage: 'idle',
      chatSessionCount: 0,
      chatPublishStage: 'failed',
      chatRetrying: false,
      chatError: 'Session ended',
    }),
    hasActiveSessions: true,
    unpausedSessionIds: ['chat-1'],
    newlyStoppedIds: [],
  });
  assert.equal(terminalChat.publishStage, 'failed');
  assert.equal(terminalChat.publishRetrying, false);
  assert.equal(terminalChat.isPublishing, false);

  const terminalSignalLost = evaluateNativeChatStatusEvent({
    snapshot: makeStatus({
      gpsStage: 'signal_unavailable',
      gpsError: 'Location provider failed',
      chatSessionCount: 0,
      chatPublishStage: 'idle',
    }),
    hasActiveSessions: true,
    unpausedSessionIds: ['chat-1'],
    newlyStoppedIds: [],
  });
  assert.equal(terminalSignalLost.publishStage, 'waiting_for_gps');
  assert.equal(terminalSignalLost.isPublishing, false);

  const familyRevoked = mapNativeStatusToFamilyState({
    snapshot: makeStatus({
      gpsStage: 'active',
      familyEnabled: false,
      familyPublishStage: 'failed',
      familyRetrying: false,
      familyError: 'Family location sharing is no longer active or authorized.',
    }),
    hasActiveFamilyShare: true,
  });
  assert.equal(familyRevoked.publisherRetrying, false);
  assert.equal(familyRevoked.familyRevokedDetected, true);

  const familyRetrying = mapNativeStatusToFamilyState({
    snapshot: makeStatus({
      gpsStage: 'active',
      familyEnabled: true,
      familyPublishStage: 'failed',
      familyRetrying: true,
      familyError: 'Temporary server error',
    }),
    hasActiveFamilyShare: true,
  });
  assert.equal(familyRetrying.publisherRetrying, true);
  assert.equal(familyRetrying.familyRevokedDetected, false);
});

test('ensureNativeShareLocationPermission permits approximate location without blocking and supports GPS toggle recovery', async () => {
  const approxResult = await ensureNativeShareLocationPermission({
    async checkPermissions() {
      return makePerm({
        fineLocation: 'denied',
        coarseLocation: 'granted',
        locationGranted: true,
      });
    },
    async requestPermissions() {
      throw new Error('Should not re-prompt when coarse location is already granted');
    },
  });
  assert.equal(approxResult.granted, true);
  assert.equal(approxResult.status, 'approximate');

  assert.equal(
    shouldStartNativeFamilyLiveShare({
      hasActiveFamilyShare: true,
      permissionGranted: true,
      locationServicesEnabled: true,
      snapshot: makeStatus({
        gpsStage: 'location_services_disabled',
        locationServicesEnabled: false,
        familyEnabled: true,
      }),
      previouslyBlocked: false,
    }),
    true
  );
});

