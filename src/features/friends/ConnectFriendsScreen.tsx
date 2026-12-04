import React, { useState } from 'react';
import {
  Check,
  Loader2,
  MessageCircle,
  Search,
  ShieldCheck,
  UserCheck,
  UserMinus,
  UserPlus,
  UsersRound,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import type { AuthState } from '../../services/auth/authState';
import type {
  FriendListItem,
  FriendRequestDecision,
  FriendRequestItem,
  UsernameLookupResult,
} from '../../services/friends/friendsService';
import type { FriendsFeedback } from '../../hooks/useFriends';
import { formatDateShort } from '../../utils/format';
import { getFriendsAccessState, getSearchRelationshipDisplay } from './friendsViewModel';

interface ConnectFriendsScreenProps {
  auth: AuthState;
  incomingRequests: FriendRequestItem[];
  outgoingRequests: FriendRequestItem[];
  friends: FriendListItem[];
  isLoadingLists: boolean;
  searchResult: UsernameLookupResult | null;
  lastSearchedUsername: string | null;
  isSearching: boolean;
  searchError: string | null;
  busyActionKey: string | null;
  feedback: FriendsFeedback | null;
  onSearchUsername: (username: string) => Promise<boolean>;
  onSendRequest: (targetUserId: string, targetUsername?: string) => Promise<boolean>;
  onRespondRequest: (
    requestId: string,
    decision: FriendRequestDecision,
    peerUsername?: string
  ) => Promise<boolean>;
  onRemoveFriend: (targetUserId: string, username: string) => Promise<boolean>;
  onMessageFriend?: (friendUserId: string) => Promise<void> | void;
  isOpeningChat?: boolean;
  onClearFeedback?: () => void;
  onOpenProfile?: () => void;
}

export const ConnectFriendsScreen: React.FC<ConnectFriendsScreenProps> = ({
  auth,
  incomingRequests,
  outgoingRequests,
  friends,
  isLoadingLists,
  searchResult,
  lastSearchedUsername,
  isSearching,
  searchError,
  busyActionKey,
  feedback,
  onSearchUsername,
  onSendRequest,
  onRespondRequest,
  onRemoveFriend,
  onMessageFriend,
  isOpeningChat = false,
  onClearFeedback,
  onOpenProfile,
}) => {
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<'friends' | 'requests' | 'sent'>('friends');
  const [friendToRemove, setFriendToRemove] = useState<FriendListItem | null>(null);

  const access = getFriendsAccessState(auth);
  const canUse = access.kind === 'ready';
  const anyActionBusy = busyActionKey !== null;

  const handleSearchSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canUse || isSearching) return;
    await onSearchUsername(query);
  };

  const handleConfirmRemove = async () => {
    if (!friendToRemove || anyActionBusy) return;
    const target = friendToRemove;
    setFriendToRemove(null);
    await onRemoveFriend(target.friendUserId, target.username);
  };

  const searchDisplay = searchResult
    ? getSearchRelationshipDisplay(searchResult.relationshipStatus)
    : null;

  return (
    <div className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 dark:from-slate-950 dark:via-slate-950 dark:to-blue-950/30" data-testid="connect-friends-screen">
      <div className="max-w-5xl mx-auto px-3 sm:px-6 pt-[10mm] pb-3 md:py-8 space-y-3 sm:space-y-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Connect Friends
          </h1>
          <p className="w3d-canvas-muted mt-1 hidden text-sm text-slate-600 dark:text-slate-400 sm:block">
            Find people by username and manage your connections. Location sharing always requires separate consent.
          </p>
        </div>

        {access.kind === 'loading' && (
          <div
            role="status"
            className="w3d-card p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm text-slate-700 dark:text-slate-200 flex items-center gap-3"
            data-testid="friends-auth-loading"
          >
            <Loader2 className="w3d-accent-icon w-5 h-5 shrink-0 text-blue-600 dark:text-blue-400 animate-spin" />
            <div>
              <p className="font-semibold">{access.title}</p>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">{access.description}</p>
            </div>
          </div>
        )}

        {(access.kind === 'signed-out' || access.kind === 'profile-incomplete') && (
          <div
            role="status"
            className="w3d-status-info p-4 rounded-2xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 text-sm text-blue-950 dark:text-blue-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
            data-testid="friends-auth-gate"
          >
            <div className="flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 shrink-0 text-blue-600 dark:text-blue-400 mt-0.5" />
              <div>
                <p className="font-semibold">{access.title}</p>
                <p className="mt-1 text-xs leading-relaxed text-blue-900/80 dark:text-blue-100/80">
                  {access.description}
                </p>
              </div>
            </div>
            {onOpenProfile && (
              <button
                type="button"
                onClick={onOpenProfile}
                className="w3d-btn-primary min-h-[40px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center"
              >
                {access.kind === 'profile-incomplete' ? 'Finish Profile' : 'Go to My Profile'}
              </button>
            )}
          </div>
        )}

        {access.kind === 'configuration-error' && (
          <div
            role="alert"
            className="w3d-status-danger p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-sm text-rose-900 dark:text-rose-100"
            data-testid="friends-config-error"
          >
            <p className="font-semibold">{access.title}</p>
            <p className="mt-1 text-xs">{access.description}</p>
          </div>
        )}

        {feedback && (
          <div
            role={feedback.type === 'error' ? 'alert' : 'status'}
            className={`p-3.5 rounded-2xl border text-xs flex items-center justify-between gap-3 ${
              feedback.type === 'error'
                ? 'w3d-status-danger bg-rose-50 dark:bg-rose-950/60 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-100'
                : feedback.type === 'success'
                  ? 'w3d-status-success bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
                  : 'w3d-status-info bg-blue-50 dark:bg-blue-950/50 border-blue-200 dark:border-blue-800 text-blue-950 dark:text-blue-100'
            }`}
            data-testid="friends-feedback-banner"
          >
            <span>{feedback.message}</span>
            {onClearFeedback && (
              <button
                type="button"
                onClick={onClearFeedback}
                aria-label="Dismiss message"
                className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        {/* 1. Find by username */}
        <section className="w3d-card rounded-2xl bg-white/75 dark:bg-slate-900/65 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-lg shadow-slate-900/5 p-3 sm:p-5 space-y-2.5">
          <div className="flex items-center gap-2">
            <Search className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Find friends</h2>
          </div>

          <form onSubmit={(event) => void handleSearchSubmit(event)} className="flex flex-row gap-2">
            <label className="relative flex-1">
              <span className="sr-only">Search by unique username</span>
              <Search className="w3d-inset-muted absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  if (searchError) onClearFeedback?.();
                }}
                disabled={!canUse || isSearching}
                placeholder={canUse ? 'Enter exact username (e.g. trail_rider)' : 'Sign in with a profile to search'}
                autoComplete="off"
                spellCheck={false}
                className="w3d-input w-full min-h-[40px] pl-9 pr-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 disabled:opacity-60 disabled:cursor-not-allowed"
              />
            </label>
            <button
              type="submit"
              disabled={!canUse || isSearching}
              className="w3d-btn-primary min-h-[40px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap shrink-0 shadow-md shadow-blue-600/20"
            >
              {isSearching && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{isSearching ? 'Searching…' : 'Search'}</span>
            </button>
          </form>

          {searchError && (
            <div
              role="alert"
              className="w3d-status-danger p-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100"
              data-testid="friends-search-error"
            >
              {searchError}
            </div>
          )}

          {canUse && searchResult && searchDisplay && (
            <div
              className="w3d-surface-secondary p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              data-testid="friends-search-result"
            >
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                  {searchResult.displayName || `@${searchResult.username}`}
                </p>
                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">@{searchResult.username}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {searchDisplay.actionMode === 'none' && (
                  <span className="w3d-badge-neutral inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-xl bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-medium">
                    <UserCheck className="w3d-accent-icon w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                    <span>{searchDisplay.statusLabel}</span>
                  </span>
                )}

                {searchDisplay.actionMode === 'add-friend' && (
                  <button
                    type="button"
                    disabled={anyActionBusy}
                    onClick={() => void onSendRequest(searchResult.userId, searchResult.username)}
                    className="w3d-btn-primary min-h-[40px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold transition-colors flex items-center gap-1.5"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>{busyActionKey === `send:${searchResult.userId}` ? 'Sending…' : 'Add Friend'}</span>
                  </button>
                )}

                {searchDisplay.actionMode === 'respond-incoming' && searchResult.pendingRequestId && (
                  <>
                    <button
                      type="button"
                      disabled={anyActionBusy}
                      onClick={() =>
                        void onRespondRequest(
                          searchResult.pendingRequestId!,
                          'accept',
                          searchResult.username
                        )
                      }
                      className="w3d-btn-primary min-h-[40px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold transition-colors flex items-center gap-1.5"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>
                        {busyActionKey === `accept:${searchResult.pendingRequestId}` ? 'Accepting…' : 'Accept'}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={anyActionBusy}
                      onClick={() =>
                        void onRespondRequest(
                          searchResult.pendingRequestId!,
                          'decline',
                          searchResult.username
                        )
                      }
                      className="w3d-btn-secondary min-h-[40px] px-3.5 rounded-xl bg-slate-200/80 dark:bg-slate-800 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-medium transition-colors flex items-center gap-1.5"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>
                        {busyActionKey === `decline:${searchResult.pendingRequestId}` ? 'Declining…' : 'Decline'}
                      </span>
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {canUse && lastSearchedUsername !== null && !searchResult && !isSearching && !searchError && (
            <div
              role="status"
              className="w3d-surface-secondary p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400"
              data-testid="friends-search-empty"
            >
              No account found matching <span className="font-semibold text-slate-800 dark:text-slate-200">@{lastSearchedUsername}</span>. Check the exact spelling and try again.
            </div>
          )}

          <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
            Exact username search reveals only username and display name. Adding a friend never enables location sharing by itself.
          </p>
        </section>

        <div className="space-y-3">
          <div className="w3d-segmented-track relative isolate grid grid-cols-3 gap-1 rounded-2xl border border-white/70 dark:border-white/10 bg-white/55 dark:bg-white/[0.06] backdrop-blur-2xl p-1 shadow-lg shadow-slate-900/5" role="tablist" aria-label="Friend sections">
            <span
              aria-hidden="true"
              className="w3d-segmented-indicator pointer-events-none absolute left-1 top-1 bottom-1 z-0 w-[calc((100%-16px)/3)] rounded-xl border border-slate-300/80 dark:border-white/10 bg-gradient-to-br from-slate-200/95 to-blue-100/90 dark:from-white/16 dark:to-blue-400/10 backdrop-blur-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.8),0_3px_12px_rgba(59,130,246,0.16)] transition-transform duration-[460ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform"
              style={{ transform: `translateX(${activeTab === 'friends' ? 0 : activeTab === 'requests' ? 100 : 200}%)` }}
            />
            <button type="button" role="tab" aria-selected={activeTab === 'friends'} onClick={() => setActiveTab('friends')} className={`relative z-10 min-h-[40px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-colors duration-300 ${activeTab === 'friends' ? 'w3d-segmented-tab-active text-blue-700 dark:text-white' : 'w3d-segmented-tab-idle text-slate-600 dark:text-slate-300'}`}><span className="block">Friends</span><span className="text-[10px] opacity-70">{friends.length}</span></button>
            <button type="button" role="tab" aria-selected={activeTab === 'requests'} onClick={() => setActiveTab('requests')} className={`relative z-10 min-h-[40px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-colors duration-300 ${activeTab === 'requests' ? 'w3d-segmented-tab-active text-blue-700 dark:text-white' : 'w3d-segmented-tab-idle text-slate-600 dark:text-slate-300'}`}><span className="block">Requests</span><span className="text-[10px] opacity-70">{incomingRequests.length}</span>{incomingRequests.length > 0 && <span className="w3d-accent-dot absolute top-1.5 right-2 w-1.5 h-1.5 rounded-full bg-blue-500" />}</button>
            <button type="button" role="tab" aria-selected={activeTab === 'sent'} onClick={() => setActiveTab('sent')} className={`relative z-10 min-h-[46px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-colors duration-300 ${activeTab === 'sent' ? 'w3d-segmented-tab-active text-blue-700 dark:text-white' : 'w3d-segmented-tab-idle text-slate-600 dark:text-slate-300'}`}><span className="block">Sent</span><span className="text-[10px] opacity-70">{outgoingRequests.length}</span></button>
          </div>
          {/* 2. Friend requests */}
          <section className={`${activeTab === 'requests' || activeTab === 'sent' ? '' : 'hidden'} w3d-card rounded-2xl bg-white/75 dark:bg-slate-900/65 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-lg shadow-slate-900/5 overflow-hidden flex flex-col`}>
            <div className="w3d-divider-bottom px-3.5 py-3 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <UserPlus className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{activeTab === 'sent' ? 'Outgoing requests' : 'Friend requests'}</h2>
              </div>
              <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                {canUse ? `${activeTab === 'sent' ? outgoingRequests.length : incomingRequests.length} pending` : 'Account required'}
              </span>
            </div>

            {!canUse ? (
              <div className="p-8 text-center">
                <div className="w3d-icon-badge w-11 h-11 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
                  <UserPlus className="w-5 h-5" />
                </div>
                <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                  Requests will appear here
                </p>
                <p className="w3d-muted mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Sign in and complete your profile to send or receive friend requests.
                </p>
              </div>
            ) : isLoadingLists ? (
              <div className="w3d-muted p-8 text-center text-xs text-slate-500 dark:text-slate-400 flex items-center justify-center gap-2" data-testid="requests-loading">
                <Loader2 className="w3d-accent-icon w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
                <span>Loading friend requests…</span>
              </div>
            ) : (
              <div className="w3d-divide-y divide-y divide-slate-100 dark:divide-slate-800">
                {/* Incoming requests */}
                <div className={`${activeTab === 'requests' ? '' : 'hidden'} p-2.5 sm:p-5 space-y-2.5`} data-testid="incoming-requests-section">
                  <div className="flex items-center justify-between">
                    <h3 className="w3d-muted text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                      Incoming ({incomingRequests.length})
                    </h3>
                  </div>
                  {incomingRequests.length === 0 ? (
                    <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 py-2">
                      No incoming friend requests.
                    </p>
                  ) : (
                    <ul className="space-y-2.5">
                      {incomingRequests.map((req) => (
                        <li
                          key={req.requestId}
                          className="w3d-surface-secondary p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                              {req.peerDisplayName || `@${req.peerUsername}`}
                            </p>
                            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate">
                              @{req.peerUsername} · {formatDateShort(Date.parse(req.createdAt))}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={anyActionBusy}
                              onClick={() => void onRespondRequest(req.requestId, 'accept', req.peerUsername)}
                              className="w3d-btn-primary min-h-[36px] px-3 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold transition-colors flex items-center gap-1"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>{busyActionKey === `accept:${req.requestId}` ? 'Accepting…' : 'Accept'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={anyActionBusy}
                              onClick={() => void onRespondRequest(req.requestId, 'decline', req.peerUsername)}
                              className="w3d-btn-secondary min-h-[36px] px-3 rounded-xl bg-slate-200/80 dark:bg-slate-800 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-medium transition-colors flex items-center gap-1"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>{busyActionKey === `decline:${req.requestId}` ? 'Declining…' : 'Decline'}</span>
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {/* Outgoing requests */}
                <div className={`${activeTab === 'sent' ? '' : 'hidden'} p-3.5 sm:p-5 space-y-3`} data-testid="outgoing-requests-section">
                  <div className="flex items-center justify-between">
                    <h3 className="w3d-muted text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                      Outgoing ({outgoingRequests.length})
                    </h3>
                  </div>
                  {outgoingRequests.length === 0 ? (
                    <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 py-2">
                      No outgoing friend requests.
                    </p>
                  ) : (
                    <ul className="space-y-2.5">
                      {outgoingRequests.map((req) => (
                        <li
                          key={req.requestId}
                          className="w3d-surface-secondary p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                              {req.peerDisplayName || `@${req.peerUsername}`}
                            </p>
                            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate">
                              @{req.peerUsername} · {formatDateShort(Date.parse(req.createdAt))}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={anyActionBusy}
                            onClick={() => void onRespondRequest(req.requestId, 'cancel', req.peerUsername)}
                            className="w3d-btn-secondary min-h-[36px] px-3 rounded-xl bg-slate-200/80 dark:bg-slate-800 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-medium transition-colors shrink-0"
                          >
                            {busyActionKey === `cancel:${req.requestId}` ? 'Canceling…' : 'Cancel'}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </section>

          {/* 3. Your friends */}
          <section className={`${activeTab === 'friends' ? '' : 'hidden'} w3d-card rounded-2xl bg-white/75 dark:bg-slate-900/65 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-lg shadow-slate-900/5 overflow-hidden flex flex-col`}>
            <div className="w3d-divider-bottom p-5 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <UsersRound className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Your friends</h2>
              </div>
              <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                {canUse ? `${friends.length} ${friends.length === 1 ? 'friend' : 'friends'}` : 'Account required'}
              </span>
            </div>

            {!canUse ? (
              <div className="p-8 text-center">
                <div className="w3d-icon-badge w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center mx-auto">
                  <UsersRound className="w-5 h-5" />
                </div>
                <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                  Friends will appear here
                </p>
                <p className="w3d-muted mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Accepted connections will appear here. Location sharing always requires separate consent.
                </p>
              </div>
            ) : isLoadingLists ? (
              <div className="w3d-muted p-8 text-center text-xs text-slate-500 dark:text-slate-400 flex items-center justify-center gap-2" data-testid="friends-loading">
                <Loader2 className="w3d-accent-icon w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
                <span>Loading your friends…</span>
              </div>
            ) : friends.length === 0 ? (
              <div className="p-8 text-center" data-testid="friends-empty">
                <div className="w3d-icon-badge w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center mx-auto">
                  <UsersRound className="w-5 h-5" />
                </div>
                <p className="mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">No friends yet</p>
                <p className="w3d-muted mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Search by exact username or accept an incoming request to connect.
                </p>
              </div>
            ) : (
              <ul className="p-2.5 sm:p-5 space-y-2" data-testid="friends-list">
                {friends.map((friend) => (
                  <li
                    key={friend.friendshipId}
                    className="w3d-surface-secondary p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {friend.displayName || `@${friend.username}`}
                      </p>
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate">
                        @{friend.username} · Connected {formatDateShort(Date.parse(friend.createdAt))}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {onMessageFriend && (
                        <button
                          type="button"
                          disabled={anyActionBusy || isOpeningChat}
                          onClick={() => void onMessageFriend(friend.friendUserId)}
                          className="w3d-btn-primary w-[88px] min-h-[38px] px-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold transition-colors flex items-center justify-center gap-1"
                          data-testid={`message-friend-${friend.friendUserId}`}
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>Message</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={anyActionBusy}
                        onClick={() => setFriendToRemove(friend)}
                        className="w3d-btn-secondary-danger w-[88px] min-h-[38px] px-2 rounded-xl bg-slate-200/80 dark:bg-slate-800 hover:bg-rose-50 dark:hover:bg-rose-950/60 hover:text-rose-700 dark:hover:text-rose-300 disabled:opacity-50 text-slate-700 dark:text-slate-200 text-xs font-medium transition-colors flex items-center justify-center gap-1"
                      >
                        <UserMinus className="w-3.5 h-3.5" />
                        <span>
                          {busyActionKey === `remove:${friend.friendUserId}` ? <>Removing…</> : <><span className="block leading-[12px]">Remove</span><span className="block leading-[12px]">Friends</span></>}
                        </span>
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={friendToRemove !== null}
        title={friendToRemove ? `Remove @${friendToRemove.username}?` : 'Remove friend?'}
        description={
          friendToRemove
            ? `Removing @${friendToRemove.username} ends your friendship on Route Tracker. Any existing conversations and messages will remain intact, and you can send a new friend request later.`
            : ''
        }
        confirmLabel="Remove Friend"
        destructive
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => setFriendToRemove(null)}
      />
    </div>
  );
};
