import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthState } from '../../services/auth/authState';
import { getFriendsAccessState, getSearchRelationshipDisplay } from './friendsViewModel';

const completedProfile = {
  user_id: 'user-1',
  username: 'alice_trail',
  display_name: 'Alice',
  created_at: '2026-11-18T00:00:00.000Z',
  updated_at: '2026-11-18T00:00:00.000Z',
};

test('getFriendsAccessState handles loading, signed-out, profile-setup, configuration-error, and authenticated states', () => {
  assert.equal(
    getFriendsAccessState({ phase: 'loading', userId: null, email: null, profile: null, error: null }).kind,
    'loading'
  );
  assert.equal(
    getFriendsAccessState({ phase: 'signed-out', userId: null, email: null, profile: null, error: null }).kind,
    'signed-out'
  );
  assert.equal(
    getFriendsAccessState({
      phase: 'profile-setup',
      userId: 'user-1',
      email: 'alice@example.com',
      profile: null,
      error: null,
    }).kind,
    'profile-incomplete'
  );
  assert.equal(
    getFriendsAccessState({
      phase: 'configuration-error',
      userId: null,
      email: null,
      profile: null,
      error: 'Missing config',
    }).kind,
    'configuration-error'
  );

  const authReady: AuthState = {
    phase: 'authenticated',
    userId: 'user-1',
    email: 'alice@example.com',
    profile: completedProfile,
    error: null,
  };
  assert.equal(getFriendsAccessState(authReady).kind, 'ready');
});

test('getSearchRelationshipDisplay maps all five lookup relationship states to expected UI labels and actions', () => {
  assert.deepEqual(getSearchRelationshipDisplay('self'), {
    statusLabel: 'This is your account',
    actionMode: 'none',
  });
  assert.deepEqual(getSearchRelationshipDisplay('friends'), {
    statusLabel: 'Already friends',
    actionMode: 'none',
  });
  assert.deepEqual(getSearchRelationshipDisplay('outgoing_pending'), {
    statusLabel: 'Request sent',
    actionMode: 'none',
  });
  assert.deepEqual(getSearchRelationshipDisplay('incoming_pending'), {
    statusLabel: 'Sent you a friend request',
    actionMode: 'respond-incoming',
  });
  assert.deepEqual(getSearchRelationshipDisplay('none'), {
    statusLabel: 'Available to connect',
    actionMode: 'add-friend',
  });
});
