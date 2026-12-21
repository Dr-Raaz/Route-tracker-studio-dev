import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import {
  getUserRealtimeTopic,
  parseChatInvalidationPayload,
  parseFamilyInvalidationPayload,
  parseFriendInvalidationPayload,
  parseGroupRideAlertUpdatedPayload,
  parseGroupRideLocationUpdatedPayload,
  parseLocationShareInvalidationPayload,
  subscribeToUserRealtimeChannel,
} from './userRealtimeChannel';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('getUserRealtimeTopic scopes private channel to authenticated user id', () => {
  assert.equal(getUserRealtimeTopic('user-123'), 'user:user-123');
});

test('parseChatInvalidationPayload extracts invalidation metadata only and rejects malformed payloads', () => {
  assert.deepEqual(
    parseChatInvalidationPayload({
      event: 'chat_invalidation',
      payload: {
        kind: 'message_created',
        conversation_id: 'conv-1',
        message_id: 'msg-1',
        body: 'ignored',
      },
    }),
    {
      kind: 'message_created',
      conversationId: 'conv-1',
      messageId: 'msg-1',
    }
  );

  assert.deepEqual(
    parseChatInvalidationPayload({
      kind: 'read_updated',
      conversation_id: 'conv-2',
    }),
    {
      kind: 'read_updated',
      conversationId: 'conv-2',
      messageId: null,
    }
  );

  assert.equal(parseChatInvalidationPayload(null), null);
  assert.equal(parseChatInvalidationPayload({ kind: 'unknown', conversation_id: 'conv-1' }), null);
  assert.equal(parseChatInvalidationPayload({ kind: 'message_created', conversation_id: '   ' }), null);
});

test('parseFriendInvalidationPayload extracts valid friend invalidation metadata and rejects malformed payloads', () => {
  assert.deepEqual(
    parseFriendInvalidationPayload({
      event: 'friend_invalidation',
      payload: {
        kind: 'friend_request_created',
        request_id: 'req-1',
        username: 'ignored',
      },
    }),
    {
      kind: 'friend_request_created',
      requestId: 'req-1',
    }
  );

  assert.deepEqual(
    parseFriendInvalidationPayload({
      kind: 'friend_request_updated',
      request_id: 'req-2',
    }),
    {
      kind: 'friend_request_updated',
      requestId: 'req-2',
    }
  );

  assert.deepEqual(
    parseFriendInvalidationPayload({
      kind: 'friendship_removed',
    }),
    {
      kind: 'friendship_removed',
      requestId: null,
    }
  );

  assert.equal(parseFriendInvalidationPayload(null), null);
  assert.equal(parseFriendInvalidationPayload({ kind: 'unknown' }), null);
});

test('subscribeToUserRealtimeChannel awaits setAuth before subscribing and triggers onSubscribed on reconnect', async () => {
  const events: string[] = [];
  const setAuthDeferred = createDeferred<void>();
  const handlers: {
    subscribe: ((status: string) => void) | undefined;
    broadcast: ((payload: unknown) => void) | undefined;
  } = {
    subscribe: undefined,
    broadcast: undefined,
  };
  let removedChannelCount = 0;

  const fakeChannel = {
    on(_type: string, _filter: unknown, cb: (payload: unknown) => void) {
      handlers.broadcast = cb;
      return fakeChannel;
    },
    subscribe(cb: (status: string) => void) {
      events.push('subscribe');
      handlers.subscribe = cb;
      return fakeChannel;
    },
  };

  const fakeClient = {
    channel(topic: string, options: unknown) {
      events.push(`channel:${topic}`);
      assert.deepEqual(options, { config: { private: true } });
      return fakeChannel;
    },
    removeChannel() {
      removedChannelCount += 1;
      return Promise.resolve('ok');
    },
    auth: {
      async getSession() {
        events.push('getSession');
        return { data: { session: { access_token: 'jwt-token-1' } } };
      },
    },
    realtime: {
      setAuth(token: string) {
        events.push(`setAuth:start:${token}`);
        return setAuthDeferred.promise.then(() => {
          events.push('setAuth:done');
        });
      },
    },
  } as unknown as SupabaseClient<Database>;

  let subscribedCount = 0;
  const receivedKinds: string[] = [];

  const cleanup = subscribeToUserRealtimeChannel(fakeClient, 'user-abc', {
    onChatInvalidation: (event) => receivedKinds.push(event.kind),
    onSubscribed: () => {
      subscribedCount += 1;
    },
  });

  // Let getSession resolve and enter setAuth, while setAuth is still pending.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, ['channel:user:user-abc', 'getSession', 'setAuth:start:jwt-token-1']);
  assert.equal(handlers.subscribe, undefined);

  setAuthDeferred.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(events, [
    'channel:user:user-abc',
    'getSession',
    'setAuth:start:jwt-token-1',
    'setAuth:done',
    'subscribe',
  ]);

  const onSubscribe = handlers.subscribe as ((status: string) => void) | undefined;
  const onBroadcast = handlers.broadcast as ((payload: unknown) => void) | undefined;
  if (typeof onSubscribe !== 'function' || typeof onBroadcast !== 'function') {
    assert.fail('Expected channel.on and channel.subscribe callbacks to be registered');
  }

  onSubscribe('SUBSCRIBED');
  onSubscribe('CLOSED');
  onSubscribe('SUBSCRIBED');
  assert.equal(subscribedCount, 2);

  onBroadcast({ kind: 'message_created', conversation_id: 'conv-1' });
  assert.deepEqual(receivedKinds, ['message_created']);

  cleanup();
  assert.equal(removedChannelCount, 1);

  // Events arriving after cleanup are ignored.
  onSubscribe('SUBSCRIBED');
  onBroadcast({ kind: 'read_updated', conversation_id: 'conv-1' });
  assert.equal(subscribedCount, 2);
  assert.deepEqual(receivedKinds, ['message_created']);
});

test('subscribeToUserRealtimeChannel cancels subscribe if cleaned up while awaiting setAuth and handles sync setAuth', async () => {
  const setAuthDeferred = createDeferred<void>();
  let subscribeCalls = 0;

  const asyncClient = {
    channel() {
      return {
        on() {
          return this;
        },
        subscribe() {
          subscribeCalls += 1;
          return this;
        },
      };
    },
    removeChannel: () => Promise.resolve('ok'),
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'jwt-2' } } }),
    },
    realtime: {
      setAuth: () => setAuthDeferred.promise,
    },
  } as unknown as SupabaseClient<Database>;

  const cleanup = subscribeToUserRealtimeChannel(asyncClient, 'user-xyz', {
    onChatInvalidation: () => undefined,
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  cleanup();
  setAuthDeferred.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(subscribeCalls, 0);

  let syncSubscribeCalls = 0;
  const syncClient = {
    channel() {
      return {
        on() {
          return this;
        },
        subscribe(cb: (status: string) => void) {
          syncSubscribeCalls += 1;
          cb('SUBSCRIBED');
          return this;
        },
      };
    },
    removeChannel: () => Promise.resolve('ok'),
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'jwt-3' } } }),
    },
    realtime: {
      setAuth: () => undefined,
    },
  } as unknown as SupabaseClient<Database>;

  let syncSubscribed = 0;
  const cleanupSync = subscribeToUserRealtimeChannel(syncClient, 'user-sync', {
    onChatInvalidation: () => undefined,
    onSubscribed: () => {
      syncSubscribed += 1;
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(syncSubscribeCalls, 1);
  assert.equal(syncSubscribed, 1);
  cleanupSync();
});

test('single user:<uid> channel dispatches both chat_invalidation and friend_invalidation events without duplicate channels', async () => {
  let channelCalls = 0;
  const eventHandlers = new Map<string, (payload: unknown) => void>();

  const fakeChannel = {
    on(_type: string, filter: { event?: string }, cb: (payload: unknown) => void) {
      if (filter?.event) {
        eventHandlers.set(filter.event, cb);
      }
      return fakeChannel;
    },
    subscribe(cb: (status: string) => void) {
      cb('SUBSCRIBED');
      return fakeChannel;
    },
  };

  const fakeClient = {
    channel() {
      channelCalls += 1;
      return fakeChannel;
    },
    removeChannel: () => Promise.resolve('ok'),
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'jwt-shared' } } }),
    },
    realtime: {
      setAuth: () => undefined,
    },
  } as unknown as SupabaseClient<Database>;

  const chatKinds: string[] = [];
  const friendKinds: string[] = [];
  const locationShareEvents: Array<{ kind: string; sessionId: string }> = [];

  const cleanup = subscribeToUserRealtimeChannel(fakeClient, 'user-shared', {
    onChatInvalidation: (e) => chatKinds.push(e.kind),
    onFriendInvalidation: (e) => friendKinds.push(e.kind),
    onLocationShareInvalidation: (e) => locationShareEvents.push(e),
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(channelCalls, 1);

  eventHandlers.get('chat_invalidation')?.({ kind: 'message_created', conversation_id: 'c1', message_id: 'm1' });
  eventHandlers.get('friend_invalidation')?.({ kind: 'friend_request_created', request_id: 'r1' });
  eventHandlers.get('location_share_invalidation')?.({
    event: 'location_share_invalidation',
    payload: { kind: 'location_share_accepted', session_id: 's1' },
  });

  assert.deepEqual(chatKinds, ['message_created']);
  assert.deepEqual(friendKinds, ['friend_request_created']);
  assert.deepEqual(locationShareEvents, [{ kind: 'location_share_accepted', sessionId: 's1' }]);

  cleanup();
});

test('parseLocationShareInvalidationPayload parses all 8 lifecycle and pause kinds and rejects malformed payloads', () => {
  const validKinds = [
    'location_share_requested',
    'location_share_accepted',
    'location_share_declined',
    'location_share_ended',
    'location_share_extended',
    'location_share_expired',
    'location_share_canceled',
    'location_share_pause_changed',
  ] as const;

  for (const kind of validKinds) {
    assert.deepEqual(
      parseLocationShareInvalidationPayload({
        event: 'location_share_invalidation',
        payload: {
          kind,
          session_id: '  sess-123  ',
          latitude: 37.8,
        },
      }),
      {
        kind,
        sessionId: 'sess-123',
      }
    );
  }

  assert.deepEqual(
    parseLocationShareInvalidationPayload({
      kind: 'location_share_requested',
      session_id: 'sess-flat',
    }),
    {
      kind: 'location_share_requested',
      sessionId: 'sess-flat',
    }
  );

  assert.equal(parseLocationShareInvalidationPayload(null), null);
  assert.equal(
    parseLocationShareInvalidationPayload({ kind: 'location_share_unknown', session_id: 's1' }),
    null
  );
  assert.equal(
    parseLocationShareInvalidationPayload({ kind: 'location_share_requested', session_id: '   ' }),
    null
  );
  assert.equal(
    parseLocationShareInvalidationPayload({ kind: 'location_share_requested' }),
    null
  );
});


test('parseChatInvalidationPayload accepts receipt updates', () => {
  assert.deepEqual(
    parseChatInvalidationPayload({ kind: 'receipt_updated', conversation_id: 'conv-9' }),
    { kind: 'receipt_updated', conversationId: 'conv-9', messageId: null }
  );
});

test('parseFamilyInvalidationPayload accepts pause/resume and membership kinds without leaking extra fields', () => {
  const validKinds = [
    'family_invitation_created',
    'family_invitation_updated',
    'family_membership_revoked',
    'family_location_pause_changed',
  ] as const;

  for (const kind of validKinds) {
    assert.deepEqual(
      parseFamilyInvalidationPayload({
        event: 'family_invalidation',
        payload: {
          kind,
          invitation_id: 'inv-1',
          latitude: 51.5,
        },
      }),
      {
        kind,
        invitationId: 'inv-1',
      }
    );
  }

  assert.deepEqual(
    parseFamilyInvalidationPayload({
      kind: 'family_location_pause_changed',
    }),
    {
      kind: 'family_location_pause_changed',
      invitationId: null,
    }
  );

  assert.equal(parseFamilyInvalidationPayload(null), null);
  assert.equal(parseFamilyInvalidationPayload({ kind: 'family_unknown' }), null);
});

test('parseChatInvalidationPayload accepts reaction_updated metadata without leaking extra fields', () => {
  assert.deepEqual(
    parseChatInvalidationPayload({
      event: 'chat_invalidation',
      payload: {
        kind: 'reaction_updated',
        conversation_id: 'conv-react-1',
        message_id: 'msg-react-1',
        emoji: 'ignored-secret',
      },
    }),
    {
      kind: 'reaction_updated',
      conversationId: 'conv-react-1',
      messageId: 'msg-react-1',
    }
  );
});

test('parseGroupRideLocationUpdatedPayload parses valid live fixes and rejects malformed payloads', () => {
  assert.deepEqual(
    parseGroupRideLocationUpdatedPayload({
      event: 'group_ride_location_updated',
      payload: {
        ride_id: '  ride-42  ',
        user_id: '  rider-7 ',
        latitude: 37.7749,
        longitude: -122.4194,
        accuracy_m: 9.5,
        heading: 180,
        speed: 12.5,
        captured_at: '2026-12-20T12:00:00.000Z',
        updated_at: '2026-12-20T12:00:01.000Z',
        server_now: '2026-12-20T12:00:01.500Z',
      },
    }),
    {
      ride_id: 'ride-42',
      user_id: 'rider-7',
      latitude: 37.7749,
      longitude: -122.4194,
      accuracy_m: 9.5,
      heading: 180,
      speed: 12.5,
      captured_at: '2026-12-20T12:00:00.000Z',
      updated_at: '2026-12-20T12:00:01.000Z',
      server_now: '2026-12-20T12:00:01.500Z',
    }
  );

  assert.equal(parseGroupRideLocationUpdatedPayload(null), null);
  assert.equal(
    parseGroupRideLocationUpdatedPayload({ ride_id: '', user_id: 'r1', latitude: 0, longitude: 0, captured_at: '2026-12-20T12:00:00.000Z' }),
    null
  );
  assert.equal(
    parseGroupRideLocationUpdatedPayload({ ride_id: 'ride-1', user_id: 'r1', latitude: Number.NaN, longitude: 0, captured_at: '2026-12-20T12:00:00.000Z' }),
    null
  );
  assert.equal(
    parseGroupRideLocationUpdatedPayload({ ride_id: 'ride-1', user_id: 'r1', latitude: 10, longitude: 20, captured_at: '' }),
    null
  );
});

test('single user:<uid> channel dispatches group_ride_location_updated without opening extra channels', async () => {
  let channelCalls = 0;
  const eventHandlers = new Map<string, (payload: unknown) => void>();

  const fakeChannel = {
    on(_type: string, filter: { event?: string }, cb: (payload: unknown) => void) {
      if (filter?.event) eventHandlers.set(filter.event, cb);
      return fakeChannel;
    },
    subscribe(cb: (status: string) => void) {
      cb('SUBSCRIBED');
      return fakeChannel;
    },
  };

  const fakeClient = {
    channel() {
      channelCalls += 1;
      return fakeChannel;
    },
    removeChannel: () => Promise.resolve('ok'),
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'jwt-gr' } } }),
    },
    realtime: {
      setAuth: () => undefined,
    },
  } as unknown as SupabaseClient<Database>;

  const received: Array<{ ride_id: string; user_id: string }> = [];
  const cleanup = subscribeToUserRealtimeChannel(fakeClient, 'user-gr', {
    onChatInvalidation: () => undefined,
    onGroupRideLocationUpdated: (evt) => received.push({ ride_id: evt.ride_id, user_id: evt.user_id }),
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(channelCalls, 1);

  eventHandlers.get('group_ride_location_updated')?.({
    event: 'group_ride_location_updated',
    payload: {
      ride_id: 'ride-9',
      user_id: 'rider-3',
      latitude: 40.0,
      longitude: -74.0,
      captured_at: '2026-12-20T12:00:00.000Z',
    },
  });

  assert.deepEqual(received, [{ ride_id: 'ride-9', user_id: 'rider-3' }]);
  cleanup();
});

test('parseGroupRideAlertUpdatedPayload parses metadata-only alert invalidations without leaking coordinates', () => {
  assert.deepEqual(
    parseGroupRideAlertUpdatedPayload({
      event: 'group_ride_alert_updated',
      payload: {
        kind: 'alert_created',
        ride_id: '  ride-5 ',
        alert_id: ' alert-9 ',
        alert_kind: 'sos',
        status: 'active',
        sender_user_id: 'user-1',
        actor_user_id: 'user-1',
        updated_at: '2026-12-21T12:00:00.000Z',
        latitude: 37.77,
        longitude: -122.41,
      },
    }),
    {
      kind: 'alert_created',
      rideId: 'ride-5',
      alertId: 'alert-9',
      alertKind: 'sos',
      status: 'active',
      senderUserId: 'user-1',
      actorUserId: 'user-1',
      updatedAt: '2026-12-21T12:00:00.000Z',
    }
  );

  assert.equal(parseGroupRideAlertUpdatedPayload(null), null);
  assert.equal(
    parseGroupRideAlertUpdatedPayload({
      kind: 'alert_created',
      ride_id: 'ride-5',
      alert_id: 'alert-9',
      alert_kind: 'unknown',
      status: 'active',
      sender_user_id: 'user-1',
      updated_at: '2026-12-21T12:00:00.000Z',
    }),
    null
  );
});

test('single user:<uid> channel dispatches group_ride_alert_updated without opening extra channels', async () => {
  let channelCalls = 0;
  const eventHandlers = new Map<string, (payload: unknown) => void>();

  const fakeChannel = {
    on(_type: string, filter: { event?: string }, cb: (payload: unknown) => void) {
      if (filter?.event) eventHandlers.set(filter.event, cb);
      return fakeChannel;
    },
    subscribe(cb: (status: string) => void) {
      cb('SUBSCRIBED');
      return fakeChannel;
    },
  };

  const fakeClient = {
    channel() {
      channelCalls += 1;
      return fakeChannel;
    },
    removeChannel: () => Promise.resolve('ok'),
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'jwt-alert' } } }),
    },
    realtime: {
      setAuth: () => undefined,
    },
  } as unknown as SupabaseClient<Database>;

  const received: Array<{ alertId: string; alertKind: string }> = [];
  const cleanup = subscribeToUserRealtimeChannel(fakeClient, 'user-alert', {
    onChatInvalidation: () => undefined,
    onGroupRideAlertUpdated: (evt) =>
      received.push({ alertId: evt.alertId, alertKind: evt.alertKind }),
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(channelCalls, 1);

  eventHandlers.get('group_ride_alert_updated')?.({
    event: 'group_ride_alert_updated',
    payload: {
      kind: 'sos_resolved',
      ride_id: 'ride-5',
      alert_id: 'alert-9',
      alert_kind: 'sos',
      status: 'resolved',
      sender_user_id: 'user-1',
      actor_user_id: 'user-2',
      updated_at: '2026-12-21T12:02:00.000Z',
    },
  });

  assert.deepEqual(received, [{ alertId: 'alert-9', alertKind: 'sos' }]);
  cleanup();
});



