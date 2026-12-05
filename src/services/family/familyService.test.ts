import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { FAMILY_CONSENT_SUMMARY, FAMILY_CONSENT_VERSION } from './familyLogic';
import {
  createOrGetMyFamilyGroup,
  getFamilyMemberLocation,
  inviteFamilyMember,
  listFamilyMemberships,
  lookupFamilyInviteCandidate,
  publishFamilyLiveLocation,
  removeFamilyMember,
  respondFamilyInvitation,
  setFamilyMemberLocationPaused,
  toUserFacingFamilyError,
  UserFacingFamilyError,
} from './familyService';

type RpcCall = { fn: string; args: Record<string, unknown> | undefined };

function createMockSupabase(
  handler: (fn: string, args: Record<string, unknown> | undefined) => {
    data: unknown;
    error: unknown;
  }
) {
  const calls: RpcCall[] = [];
  const client = {
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      calls.push({ fn, args });
      return handler(fn, args);
    },
  } as unknown as SupabaseClient<Database>;
  return { client, calls };
}

test('respondFamilyInvitation enforces explicit consent before accepting and records versioned summary', async () => {
  const { client, calls } = createMockSupabase(() => ({
    data: [
      {
        invitation_id: 'inv-1',
        status: 'accepted',
        membership_id: 'mem-1',
        responded_at: '2026-12-04T12:00:00.000Z',
      },
    ],
    error: null,
  }));

  await assert.rejects(
    () =>
      respondFamilyInvitation(client, {
        invitationId: 'inv-1',
        decision: 'accept',
        consentAccepted: false,
      }),
    (err: unknown) =>
      err instanceof UserFacingFamilyError &&
      err.message.includes('acknowledge the Family location-sharing disclosures')
  );
  assert.equal(calls.length, 0);

  const accepted = await respondFamilyInvitation(client, {
    invitationId: 'inv-1',
    decision: 'accept',
    consentAccepted: true,
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.membershipId, 'mem-1');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    fn: 'respond_family_invitation',
    args: {
      p_invitation_id: 'inv-1',
      p_decision: 'accept',
      p_consent_version: FAMILY_CONSENT_VERSION,
      p_consent_summary: FAMILY_CONSENT_SUMMARY,
    },
  });
});

test('respondFamilyInvitation allows decline and cancel without consent acceptance', async () => {
  const { client, calls } = createMockSupabase((fn, args) => ({
    data: [
      {
        invitation_id: 'inv-2',
        status: args?.p_decision === 'cancel' ? 'canceled' : 'declined',
        membership_id: null,
        responded_at: '2026-12-04T12:05:00.000Z',
      },
    ],
    error: null,
  }));

  const declined = await respondFamilyInvitation(client, {
    invitationId: 'inv-2',
    decision: 'decline',
  });
  assert.equal(declined.status, 'declined');
  assert.equal(calls[0]?.args?.p_consent_version, null);

  const canceled = await respondFamilyInvitation(client, {
    invitationId: 'inv-2',
    decision: 'cancel',
  });
  assert.equal(canceled.status, 'canceled');
});

test('lookupFamilyInviteCandidate validates username syntax and maps server invite status', async () => {
  const { client, calls } = createMockSupabase(() => ({
    data: [
      {
        user_id: 'kid-1',
        username: 'kid_trail',
        display_name: 'Kid Trail',
        invite_status: 'eligible',
        pending_invitation_id: null,
      },
    ],
    error: null,
  }));

  await assert.rejects(
    () => lookupFamilyInviteCandidate(client, 'bad username!'),
    UserFacingFamilyError
  );
  assert.equal(calls.length, 0);

  const candidate = await lookupFamilyInviteCandidate(client, ' kid_trail ');
  assert.deepEqual(candidate, {
    userId: 'kid-1',
    username: 'kid_trail',
    displayName: 'Kid Trail',
    inviteStatus: 'eligible',
    pendingInvitationId: null,
  });
  assert.deepEqual(calls[0], {
    fn: 'lookup_family_invite_candidate',
    args: { candidate_username: 'kid_trail' },
  });
});

test('getFamilyMemberLocation, publishFamilyLiveLocation, removeFamilyMember, and group/invite RPCs map correctly', async () => {
  const { client, calls } = createMockSupabase((fn) => {
    if (fn === 'create_or_get_my_family_group') {
      return {
        data: [
          {
            group_id: 'grp-1',
            organizer_user_id: 'parent-1',
            name: 'Home Group',
            created_at: '2026-12-04T10:00:00.000Z',
            updated_at: '2026-12-04T10:00:00.000Z',
          },
        ],
        error: null,
      };
    }
    if (fn === 'invite_family_member') {
      return {
        data: [
          {
            invitation_id: 'inv-10',
            group_id: 'grp-1',
            outcome: 'created',
            status: 'pending',
            inviter_user_id: 'parent-1',
            recipient_user_id: 'kid-1',
            created_at: '2026-12-04T10:05:00.000Z',
            expires_at: '2026-12-11T10:05:00.000Z',
          },
        ],
        error: null,
      };
    }
    if (fn === 'publish_family_live_location') {
      return { data: '2026-12-04T12:00:01.000Z', error: null };
    }
    if (fn === 'get_family_member_location') {
      return {
        data: [
          {
            subject_user_id: 'kid-1',
            subject_username: 'kid_trail',
            subject_display_name: 'Kid Trail',
            latitude: 48.8566,
            longitude: 2.3522,
            accuracy_m: 8,
            heading: 120,
            speed: 0.9,
            captured_at: '2026-12-04T12:00:00.000Z',
            updated_at: '2026-12-04T12:00:01.000Z',
            peer_last_seen_at: '2026-12-04T12:00:02.000Z',
            server_now: '2026-12-04T12:00:05.000Z',
          },
        ],
        error: null,
      };
    }
    if (fn === 'remove_family_member') {
      return { data: true, error: null };
    }
    return { data: null, error: null };
  });

  const grp = await createOrGetMyFamilyGroup(client, 'Home Group');
  assert.equal(grp.groupId, 'grp-1');
  assert.equal(grp.name, 'Home Group');

  const inv = await inviteFamilyMember(client, 'kid-1');
  assert.equal(inv.outcome, 'created');

  const updatedAt = await publishFamilyLiveLocation(client, {
    latitude: 48.8566,
    longitude: 2.3522,
    accuracy: 8,
    heading: 120,
    speed: 0.9,
    capturedAt: '2026-12-04T12:00:00.000Z',
  });
  assert.equal(updatedAt, '2026-12-04T12:00:01.000Z');

  const snapshot = await getFamilyMemberLocation(client, 'kid-1');
  assert.equal(snapshot?.subjectUsername, 'kid_trail');
  assert.equal(snapshot?.latitude, 48.8566);
  assert.equal(snapshot?.longitude, 2.3522);

  const removed = await removeFamilyMember(client, 'mem-1');
  assert.equal(removed, true);
  assert.equal(calls.length, 5);
});

test('toUserFacingFamilyError sanitizes raw database/schema error details', () => {
  assert.ok(
    toUserFacingFamilyError({ code: 'PGRST202', message: 'relation "family_groups" does not exist' }).includes(
      'database migration'
    )
  );
  assert.ok(
    toUserFacingFamilyError({ code: '42501', message: 'permission denied for table' }).includes(
      'permission'
    )
  );
  assert.ok(
    toUserFacingFamilyError({ code: 'P0429', message: 'rate limit' }).includes('Too many searches')
  );
  assert.ok(
    toUserFacingFamilyError({ code: '23505', message: 'duplicate key' }).includes('already an active member')
  );
});

test('setFamilyMemberLocationPaused and listFamilyMemberships map pause and resume timestamps cleanly', async () => {
  const { client, calls } = createMockSupabase((fn, args) => {
    if (fn === 'set_family_member_location_paused') {
      const paused = Boolean(args?.p_paused);
      return {
        data: [
          {
            membership_id: 'mem-1',
            is_location_paused: paused,
            location_paused_at: paused ? '2026-12-05T02:00:00.000Z' : null,
            location_resumed_at: paused ? null : '2026-12-05T02:05:00.000Z',
          },
        ],
        error: null,
      };
    }
    if (fn === 'list_family_memberships') {
      return {
        data: [
          {
            membership_id: 'mem-1',
            group_id: 'grp-1',
            group_name: 'Home Group',
            my_role: 'organizer',
            peer_user_id: 'kid-1',
            peer_username: 'kid_trail',
            peer_display_name: 'Kid Trail',
            can_view_peer_location: true,
            is_sharing_with_peer: false,
            is_location_paused: true,
            location_paused_at: '2026-12-05T02:00:00.000Z',
            location_resumed_at: null,
            joined_at: '2026-12-04T10:00:00.000Z',
            consent_version: 'family-consent-v1',
            consent_accepted_at: '2026-12-04T10:00:00.000Z',
          },
        ],
        error: null,
      };
    }
    if (fn === 'get_family_member_location') {
      return {
        data: [
          {
            subject_user_id: 'kid-1',
            subject_username: 'kid_trail',
            subject_display_name: 'Kid Trail',
            latitude: null,
            longitude: null,
            accuracy_m: null,
            heading: null,
            speed: null,
            captured_at: null,
            updated_at: null,
            peer_last_seen_at: '2026-12-05T02:01:00.000Z',
            server_now: '2026-12-05T02:01:05.000Z',
            is_location_paused: true,
            location_paused_at: '2026-12-05T02:00:00.000Z',
            location_resumed_at: null,
          },
        ],
        error: null,
      };
    }
    return { data: null, error: null };
  });

  const pausedResult = await setFamilyMemberLocationPaused(client, 'mem-1', true);
  assert.deepEqual(pausedResult, {
    membershipId: 'mem-1',
    isLocationPaused: true,
    locationPausedAt: '2026-12-05T02:00:00.000Z',
    locationResumedAt: null,
  });

  const resumedResult = await setFamilyMemberLocationPaused(client, 'mem-1', false);
  assert.deepEqual(resumedResult, {
    membershipId: 'mem-1',
    isLocationPaused: false,
    locationPausedAt: null,
    locationResumedAt: '2026-12-05T02:05:00.000Z',
  });

  const list = await listFamilyMemberships(client);
  assert.equal(list[0]?.isLocationPaused, true);
  assert.equal(list[0]?.locationPausedAt, '2026-12-05T02:00:00.000Z');

  const snapshot = await getFamilyMemberLocation(client, 'kid-1');
  assert.equal(snapshot?.isLocationPaused, true);
  assert.equal(snapshot?.latitude, null);
  assert.equal(calls.length, 4);
});
