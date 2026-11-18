import type { AuthState } from '../../services/auth/authState';
import { canUseFriends, type FriendRelationshipStatus } from '../../services/friends/friendsService';

export type FriendsAccessState =
  | { kind: 'ready' }
  | { kind: 'loading'; title: string; description: string }
  | { kind: 'configuration-error'; title: string; description: string }
  | { kind: 'profile-incomplete'; title: string; description: string }
  | { kind: 'signed-out'; title: string; description: string };

export function getFriendsAccessState(auth: AuthState): FriendsAccessState {
  if (canUseFriends(auth)) {
    return { kind: 'ready' };
  }

  if (auth.phase === 'loading') {
    return {
      kind: 'loading',
      title: 'Checking your account',
      description: 'Restoring your sign-in and profile before loading Connect Friends.',
    };
  }

  if (auth.phase === 'configuration-error') {
    return {
      kind: 'configuration-error',
      title: 'Friends service unavailable',
      description: auth.error ?? 'Account services are not configured in this environment.',
    };
  }

  if (auth.phase === 'profile-setup') {
    return {
      kind: 'profile-incomplete',
      title: 'Finish creating your profile',
      description:
        'Choose your unique username in My Profile before searching for friends or sending friend requests.',
    };
  }

  return {
    kind: 'signed-out',
    title: 'Sign in and create a profile to connect with friends',
    description:
      'Local GPS recording and journey history work without an account. Sign in with your email and set up a profile in My Profile to search usernames and manage friends.',
  };
}

export interface SearchRelationshipDisplay {
  statusLabel: string;
  actionMode: 'none' | 'add-friend' | 'respond-incoming';
}

export function getSearchRelationshipDisplay(
  status: FriendRelationshipStatus
): SearchRelationshipDisplay {
  switch (status) {
    case 'self':
      return { statusLabel: 'This is your account', actionMode: 'none' };
    case 'friends':
      return { statusLabel: 'Already friends', actionMode: 'none' };
    case 'outgoing_pending':
      return { statusLabel: 'Request sent', actionMode: 'none' };
    case 'incoming_pending':
      return { statusLabel: 'Sent you a friend request', actionMode: 'respond-incoming' };
    case 'none':
      return { statusLabel: 'Available to connect', actionMode: 'add-friend' };
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}
