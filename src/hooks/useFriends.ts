import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuthState } from '../services/auth/authState';
import {
  canUseFriends,
  listFriendRequests,
  listFriends,
  lookupProfileByUsername,
  partitionFriendRequests,
  removeFriend,
  respondFriendRequest,
  sendFriendRequest,
  toUserFacingFriendsError,
  type FriendListItem,
  type FriendRequestDecision,
  type FriendRequestItem,
  type UsernameLookupResult,
} from '../services/friends/friendsService';
import { supabaseClient } from '../services/supabase/client';
import { requestPushNotification } from '../services/notifications/pushNotificationService';
import { normalizeUsername } from '../utils/username';

export interface FriendsFeedback {
  type: 'success' | 'info' | 'error';
  message: string;
}

export function useFriends(auth: AuthState) {
  const eligible = canUseFriends(auth) && supabaseClient !== null;
  const activeUserId = eligible ? auth.userId : null;

  const [requests, setRequests] = useState<FriendRequestItem[]>([]);
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [isLoadingLists, setIsLoadingLists] = useState(false);
  const [loadedListsForUserId, setLoadedListsForUserId] = useState<string | null>(null);
  const hasLoadedLists = activeUserId !== null && loadedListsForUserId === activeUserId;

  const [searchResult, setSearchResult] = useState<UsernameLookupResult | null>(null);
  const [lastSearchedUsername, setLastSearchedUsername] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FriendsFeedback | null>(null);

  const generationRef = useRef(0);
  const searchInFlightRef = useRef(false);
  const actionInFlightRef = useRef(false);

  const refreshLists = useCallback(async () => {
    const client = supabaseClient;
    if (!eligible || !client || !activeUserId) return;

    const generation = generationRef.current;
    const [nextRequests, nextFriends] = await Promise.all([
      listFriendRequests(client),
      listFriends(client),
    ]);

    if (generation !== generationRef.current) return;
    setRequests(nextRequests);
    setFriends(nextFriends);
    setLoadedListsForUserId(activeUserId);
  }, [activeUserId, eligible]);

  useEffect(() => {
    generationRef.current += 1;
    searchInFlightRef.current = false;
    actionInFlightRef.current = false;

    setRequests([]);
    setFriends([]);
    setLoadedListsForUserId(null);
    setSearchResult(null);
    setLastSearchedUsername(null);
    setSearchError(null);
    setFeedback(null);
    setBusyActionKey(null);
    setIsSearching(false);

    if (!eligible || !supabaseClient || !activeUserId) {
      setIsLoadingLists(false);
      return;
    }

    const generation = generationRef.current;
    setIsLoadingLists(true);

    void (async () => {
      try {
        await refreshLists();
      } catch (error) {
        if (generation !== generationRef.current) return;
        setFeedback({ type: 'error', message: toUserFacingFriendsError(error) });
      } finally {
        if (generation === generationRef.current) {
          setIsLoadingLists(false);
        }
      }
    })();
  }, [activeUserId, eligible, refreshLists]);

  const searchUsername = useCallback(
    async (rawQuery: string): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || searchInFlightRef.current) return false;

      searchInFlightRef.current = true;
      setIsSearching(true);
      setSearchError(null);
      setFeedback(null);

      const generation = generationRef.current;
      const normalized = normalizeUsername(rawQuery);

      try {
        const result = await lookupProfileByUsername(client, rawQuery);
        if (generation !== generationRef.current) return false;
        setSearchResult(result);
        setLastSearchedUsername(normalized);
        return true;
      } catch (error) {
        if (generation !== generationRef.current) return false;
        setSearchResult(null);
        setLastSearchedUsername(null);
        setSearchError(toUserFacingFriendsError(error));
        return false;
      } finally {
        searchInFlightRef.current = false;
        if (generation === generationRef.current) {
          setIsSearching(false);
        }
      }
    },
    [eligible]
  );

  const sendRequest = useCallback(
    async (targetUserId: string, targetUsername?: string): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || actionInFlightRef.current) return false;

      actionInFlightRef.current = true;
      setBusyActionKey(`send:${targetUserId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        const outcome = await sendFriendRequest(client, targetUserId);
        if (generation !== generationRef.current) return false;
        if (outcome.outcome === 'created') {
          void requestPushNotification(client, { kind: 'friend_request', request_id: outcome.requestId });
        }

        await refreshLists();
        if (generation !== generationRef.current) return false;

        setSearchResult((prev) =>
          prev && prev.userId === targetUserId
            ? {
                ...prev,
                relationshipStatus:
                  outcome.outcome === 'crossed_incoming' ? 'incoming_pending' : 'outgoing_pending',
                pendingRequestId: outcome.requestId,
              }
            : prev
        );

        const label = targetUsername ? `@${targetUsername}` : 'this user';
        if (outcome.outcome === 'created') {
          setFeedback({ type: 'success', message: `Friend request sent to ${label}.` });
        } else if (outcome.outcome === 'already_pending') {
          setFeedback({ type: 'info', message: `A friend request to ${label} is already pending.` });
        } else {
          setFeedback({
            type: 'info',
            message: `${label} has already sent you a friend request. Accept or decline it below.`,
          });
        }
        return true;
      } catch (error) {
        if (generation !== generationRef.current) return false;
        setFeedback({ type: 'error', message: toUserFacingFriendsError(error) });
        await refreshLists().catch(() => undefined);
        return false;
      } finally {
        actionInFlightRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const respondRequest = useCallback(
    async (
      requestId: string,
      decision: FriendRequestDecision,
      peerUsername?: string
    ): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || actionInFlightRef.current) return false;

      actionInFlightRef.current = true;
      setBusyActionKey(`${decision}:${requestId}`);
      setFeedback(null);
      const generation = generationRef.current;
      const matchedRequest = requests.find((item) => item.requestId === requestId);

      try {
        await respondFriendRequest(client, requestId, decision);
        if (generation !== generationRef.current) return false;

        await refreshLists();
        if (generation !== generationRef.current) return false;

        setSearchResult((prev) => {
          if (!prev) return prev;
          const matchesPeer =
            prev.pendingRequestId === requestId ||
            (matchedRequest !== undefined && prev.userId === matchedRequest.peerUserId);
          if (!matchesPeer) return prev;
          return {
            ...prev,
            relationshipStatus: decision === 'accept' ? 'friends' : 'none',
            pendingRequestId: null,
          };
        });

        const label = peerUsername ? `@${peerUsername}` : 'user';
        if (decision === 'accept') {
          setFeedback({
            type: 'success',
            message: `Accepted friend request from ${label}. Location sharing remains off.`,
          });
        } else if (decision === 'decline') {
          setFeedback({ type: 'info', message: `Declined friend request from ${label}.` });
        } else {
          setFeedback({ type: 'info', message: `Canceled outgoing friend request to ${label}.` });
        }
        return true;
      } catch (error) {
        if (generation !== generationRef.current) return false;
        setFeedback({ type: 'error', message: toUserFacingFriendsError(error) });
        await refreshLists().catch(() => undefined);
        return false;
      } finally {
        actionInFlightRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists, requests]
  );

  const removeExistingFriend = useCallback(
    async (targetUserId: string, username: string): Promise<boolean> => {
      const client = supabaseClient;
      if (!eligible || !client || actionInFlightRef.current) return false;

      actionInFlightRef.current = true;
      setBusyActionKey(`remove:${targetUserId}`);
      setFeedback(null);
      const generation = generationRef.current;

      try {
        const removed = await removeFriend(client, targetUserId);
        if (generation !== generationRef.current) return false;

        await refreshLists();
        if (generation !== generationRef.current) return false;

        setSearchResult((prev) =>
          prev && prev.userId === targetUserId
            ? { ...prev, relationshipStatus: 'none', pendingRequestId: null }
            : prev
        );

        setFeedback({
          type: 'info',
          message: removed
            ? `Removed @${username} from your friends. Any existing conversations remain intact.`
            : `@${username} is no longer in your friends list.`,
        });
        return true;
      } catch (error) {
        if (generation !== generationRef.current) return false;
        setFeedback({ type: 'error', message: toUserFacingFriendsError(error) });
        return false;
      } finally {
        actionInFlightRef.current = false;
        if (generation === generationRef.current) {
          setBusyActionKey(null);
        }
      }
    },
    [eligible, refreshLists]
  );

  const clearFeedback = useCallback(() => {
    setFeedback(null);
    setSearchError(null);
  }, []);

  const { incoming: incomingRequests, outgoing: outgoingRequests } = useMemo(
    () => partitionFriendRequests(requests),
    [requests]
  );

  const reconcileLists = useCallback(() => {
    void refreshLists().catch(() => undefined);
  }, [refreshLists]);

  return {
    canUseFriends: eligible,
    requests,
    incomingRequests,
    outgoingRequests,
    friends,
    isLoadingLists,
    hasLoadedLists,
    searchResult,
    lastSearchedUsername,
    isSearching,
    searchError,
    busyActionKey,
    feedback,
    searchUsername,
    sendRequest,
    respondRequest,
    removeFriend: removeExistingFriend,
    reconcileLists,
    refreshLists: () => refreshLists().catch((error) => {
      setFeedback({ type: 'error', message: toUserFacingFriendsError(error) });
    }),
    clearFeedback,
  };
}
