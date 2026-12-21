import test from 'node:test';
import assert from 'node:assert/strict';
import { getAndroidPushNotificationDestination } from './notificationNavigation';

test('friend request notifications open Friends', () => {
  assert.equal(getAndroidPushNotificationDestination({ type: 'friend_request' }), 'friends');
});

test('chat message notifications open Chat', () => {
  assert.equal(getAndroidPushNotificationDestination({ type: 'chat_message', conversationId: 'conversation-1' }), 'chat');
});

test('location request notifications open Chat', () => {
  assert.equal(getAndroidPushNotificationDestination({ type: 'location_request', sessionId: 'session-1' }), 'chat');
});

test('other location-sharing notifications also open Chat', () => {
  assert.equal(getAndroidPushNotificationDestination({ type: 'location_update' }), 'chat');
  assert.equal(getAndroidPushNotificationDestination({ type: 'location_ended' }), 'chat');
});

test('foreground tracking and live-sharing notification taps route to live, chat, and family', () => {
  assert.equal(getAndroidPushNotificationDestination({ type: 'tracking_route' }), 'live');
  assert.equal(getAndroidPushNotificationDestination({ type: 'live_share_chat' }), 'chat');
  assert.equal(getAndroidPushNotificationDestination({ type: 'live_share_family' }), 'family');
});

test('group ride update and alert notifications open Group Ride', () => {
  assert.equal(
    getAndroidPushNotificationDestination({ type: 'group_ride_update', groupRideId: 'ride-1' }),
    'group-ride'
  );
  assert.equal(
    getAndroidPushNotificationDestination({
      type: 'group_ride_alert',
      groupRideId: 'ride-1',
      groupRideAlertId: 'alert-1',
      groupRideAlertKind: 'sos',
    }),
    'group-ride'
  );
});

test('unknown or empty notification payloads are ignored', () => {
  assert.equal(getAndroidPushNotificationDestination({ type: 'unknown' }), null);
  assert.equal(getAndroidPushNotificationDestination({}), null);
});
