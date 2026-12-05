import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Clock,
  Info,
  Loader2,
  MapPin,
  MessageCircle,
  Pause,
  Play,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import type { FamilyFeedback, FamilyPublisherGpsStage } from '../../hooks/useFamily';
import type { AuthState } from '../../services/auth/authState';
import {
  canUseFamily,
  FAMILY_CONSENT_NON_CLAIM,
  formatExactTimestamp,
} from '../../services/family/familyLogic';
import type {
  FamilyGroup,
  FamilyInvitation,
  FamilyInviteCandidate,
  FamilyMembership,
} from '../../services/family/familyService';
import { FamilyConsentScreen } from './FamilyConsentScreen';

export type FamilyScreenView = 'hub' | 'parents' | 'kids';
export type FamilyParentSection = 'overview' | 'members' | 'invitations' | 'settings';

export interface FamilyScreenProps {
  auth: AuthState;
  group: FamilyGroup | null;
  incomingInvitations: readonly FamilyInvitation[];
  outgoingInvitations: readonly FamilyInvitation[];
  parentMemberships: readonly FamilyMembership[];
  kidMemberships: readonly FamilyMembership[];
  isLoadingLists: boolean;
  searchResult: FamilyInviteCandidate | null;
  lastSearchedUsername: string;
  isSearching: boolean;
  searchError: string | null;
  busyActionKey: string | null;
  feedback: FamilyFeedback;
  isPublishing?: boolean;
  publisherGpsStage?: FamilyPublisherGpsStage;
  lastPublishedAt?: string | null;
  publisherError?: string | null;
  initialView?: FamilyScreenView;
  initialParentSection?: FamilyParentSection;
  onCreateOrRenameGroup: (name?: string) => Promise<FamilyGroup | null>;
  onSearchCandidate: (username: string) => Promise<void>;
  onClearSearch: () => void;
  onSendInvite: (targetUserId: string) => Promise<boolean>;
  onCancelInvite: (invitationId: string) => Promise<boolean>;
  onAcceptInviteWithConsent: (invitationId: string, consentAccepted: boolean) => Promise<boolean>;
  onDeclineInvite: (invitationId: string) => Promise<boolean>;
  onRemoveOrLeaveMember: (membershipId: string, mode: 'remove' | 'leave') => Promise<boolean>;
  onSetMemberLocationPaused?: (membershipId: string, paused: boolean) => Promise<boolean>;
  onOpenFamilyMap: (memberUserId: string) => void;
  onOpenChatWithMember: (member: FamilyMembership) => Promise<void> | void;
  onClearFeedback?: () => void;
  onBack: () => void;
}

export const FamilyScreen: React.FC<FamilyScreenProps> = ({
  auth,
  group,
  incomingInvitations,
  outgoingInvitations,
  parentMemberships,
  kidMemberships,
  isLoadingLists,
  searchResult,
  lastSearchedUsername,
  isSearching,
  searchError,
  busyActionKey,
  feedback,
  isPublishing = false,
  publisherGpsStage = 'idle',
  lastPublishedAt = null,
  publisherError = null,
  initialView = 'hub',
  initialParentSection = 'overview',
  onCreateOrRenameGroup,
  onSearchCandidate,
  onClearSearch,
  onSendInvite,
  onCancelInvite,
  onAcceptInviteWithConsent,
  onDeclineInvite,
  onRemoveOrLeaveMember,
  onSetMemberLocationPaused,
  onOpenFamilyMap,
  onOpenChatWithMember,
  onClearFeedback,
  onBack,
}) => {
  const [view, setView] = useState<FamilyScreenView>(initialView);
  const [parentSection, setParentSection] = useState<FamilyParentSection>(initialParentSection);
  const [reviewingInviteId, setReviewingInviteId] = useState<string | null>(null);
  const [groupNameInput, setGroupNameInput] = useState(group?.name ?? 'My Family');
  const [searchInput, setSearchInput] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<
    | {
        kind: 'remove_or_leave';
        membershipId: string;
        mode: 'remove' | 'leave';
        peerLabel: string;
        groupName: string;
      }
    | {
        kind: 'pause_member';
        membershipId: string;
        peerLabel: string;
      }
    | null
  >(null);

  useEffect(() => {
    setGroupNameInput(group?.name ?? 'My Family');
  }, [group?.name]);

  const canUse = canUseFamily(auth);
  const reviewingInvitation = reviewingInviteId
    ? incomingInvitations.find((inv) => inv.invitationId === reviewingInviteId) ?? null
    : null;

  if (reviewingInvitation) {
    return (
      <FamilyConsentScreen
        invitation={reviewingInvitation}
        busyActionKey={busyActionKey}
        feedback={feedback}
        onAccept={async (invitationId, consentAccepted) => {
          const ok = await onAcceptInviteWithConsent(invitationId, consentAccepted);
          if (ok) {
            setReviewingInviteId(null);
          }
          return ok;
        }}
        onDecline={async (invitationId) => {
          const ok = await onDeclineInvite(invitationId);
          if (ok) {
            setReviewingInviteId(null);
          }
          return ok;
        }}
        onBack={() => {
          onClearFeedback?.();
          setReviewingInviteId(null);
        }}
      />
    );
  }

  const handleGroupSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canUse) return;
    await onCreateOrRenameGroup(groupNameInput);
  };

  const handleSearchSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canUse) return;
    await onSearchCandidate(searchInput);
  };

  const renderAuthGate = () => {
    if (canUse) return null;
    return (
      <div
        role="status"
        className="w3d-status-info p-3.5 rounded-2xl bg-blue-50/80 dark:bg-blue-950/55 border border-blue-200/80 dark:border-blue-800/60 text-xs text-blue-950 dark:text-blue-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        data-testid="family-auth-gate"
      >
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
          <div className="space-y-1">
            <p className="font-semibold">
              {auth.phase === 'profile-setup'
                ? 'Finish creating your profile to use Family'
                : 'Sign in with a ChaTrack account to use Family'}
            </p>
            <p className="leading-relaxed opacity-85">
              {auth.phase === 'profile-setup'
                ? 'Choose your unique username in My Profile before creating a Family group or accepting Family invitations.'
                : 'Local GPS route recording stays on this device without an account. Sign in from My Profile to manage Family safety sharing.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onBack}
          className="w3d-btn-primary self-start sm:self-auto min-h-[36px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shrink-0"
        >
          Go to My Profile
        </button>
      </div>
    );
  };

  const renderFeedback = () => {
    if (!feedback) return null;
    return (
      <div
        role={feedback.tone === 'error' ? 'alert' : 'status'}
        className={`px-3.5 py-2.5 rounded-2xl text-xs flex items-center justify-between gap-3 border ${
          feedback.tone === 'error'
            ? 'w3d-status-danger bg-rose-50/85 dark:bg-rose-950/60 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-100'
            : 'w3d-status-success bg-emerald-50/85 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
        }`}
        data-testid="family-feedback-banner"
      >
        <span>{feedback.message}</span>
        {onClearFeedback && (
          <button
            type="button"
            onClick={onClearFeedback}
            aria-label="Dismiss Family message"
            className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    );
  };

  if (view === 'hub') {
    return (
      <div
        className="w3d-screen h-full w-full overflow-y-auto bg-slate-50 dark:bg-slate-950"
        data-testid="family-hub-screen"
      >
        <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-[calc(66px+36px+env(safe-area-inset-bottom,0px))] md:py-7 space-y-4">
          <div>
            <button
              type="button"
              onClick={onBack}
              className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors"
              data-testid="family-back-to-profile-btn"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to My Profile</span>
            </button>
            <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
              Family
            </h1>
            <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
              One-way Family safety sharing and chat inside ChaTrack.
            </p>
          </div>

          {renderAuthGate()}
          {renderFeedback()}

          <div
            role="note"
            className="w3d-status-info px-3.5 py-2.5 rounded-2xl bg-blue-50/75 dark:bg-blue-950/45 border border-blue-200/70 dark:border-blue-800/60 text-xs text-blue-950 dark:text-blue-100 flex items-start gap-2.5"
            data-testid="family-non-claim-notice"
          >
            <Info className="w-4 h-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
            <span>{FAMILY_CONSENT_NON_CLAIM}</span>
          </div>

          <section
            className="grid grid-cols-1 sm:grid-cols-2 gap-3.5"
            aria-label="Family role options"
          >
            <button
              type="button"
              onClick={() => {
                onClearFeedback?.();
                setParentSection('overview');
                setView('parents');
              }}
              className="w3d-card w-full text-left rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 hover:border-blue-300 dark:hover:border-blue-700 transition-colors flex flex-col justify-between gap-4"
              data-testid="family-for-parents-btn"
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="w3d-icon-badge w-10 h-10 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                    <Users className="w-5 h-5" />
                  </span>
                  <ChevronRight className="w3d-muted w-4 h-4 text-slate-400" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    For Parents
                  </h2>
                  <p className="w3d-muted mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    Create your Family group, invite accounts by ChaTrack username, and view
                    accepted members&apos; live locations one-way.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80">
                <span className="w3d-badge-neutral px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium text-slate-700 dark:text-slate-200">
                  {parentMemberships.length}{' '}
                  {parentMemberships.length === 1 ? 'member' : 'members'}
                </span>
                {outgoingInvitations.length > 0 && (
                  <span className="w3d-badge-accent px-2 py-0.5 rounded-lg bg-blue-100 dark:bg-blue-950/80 text-[11px] font-semibold text-blue-700 dark:text-blue-300">
                    {outgoingInvitations.length} pending
                  </span>
                )}
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                onClearFeedback?.();
                setView('kids');
              }}
              className="w3d-card w-full text-left rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 hover:border-blue-300 dark:hover:border-blue-700 transition-colors flex flex-col justify-between gap-4"
              data-testid="family-for-kids-btn"
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="w3d-icon-badge w-10 h-10 rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                    <ShieldCheck className="w-5 h-5" />
                  </span>
                  <ChevronRight className="w3d-muted w-4 h-4 text-slate-400" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                    For Kids
                  </h2>
                  <p className="w3d-muted mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    Inspect incoming Family invitations, review required consent disclosures before
                    joining, and manage active Family sharing.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80">
                {incomingInvitations.length > 0 && (
                  <span
                    className="w3d-badge-danger px-2 py-0.5 rounded-lg bg-rose-600 text-[11px] font-semibold text-white"
                    data-testid="family-incoming-invite-badge"
                  >
                    {incomingInvitations.length} incoming invite
                    {incomingInvitations.length === 1 ? '' : 's'}
                  </span>
                )}
                <span className="w3d-badge-neutral px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium text-slate-700 dark:text-slate-200">
                  {kidMemberships.length} joined
                </span>
              </div>
            </button>
          </section>
        </div>
      </div>
    );
  }

  if (view === 'parents') {
    const isSavingGroup = busyActionKey === 'group';
    const openParentSection = (nextSection: FamilyParentSection) => {
      onClearFeedback?.();
      setParentSection(nextSection);
    };

    const parentSectionMeta: Record<
      Exclude<FamilyParentSection, 'overview'>,
      { title: string; description: string }
    > = {
      members: {
        title: 'Members',
        description: "View accepted members' live locations, open Family chat, or pause updates.",
      },
      invitations: {
        title: 'Invitations',
        description: 'Search by exact ChaTrack username and manage pending outgoing invitations.',
      },
      settings: {
        title: 'Family Settings',
        description: 'Manage your Family group name and review one-way safety disclosures.',
      },
    };

    const renderGroupForm = () => (
      <form onSubmit={(event) => void handleGroupSubmit(event)} className="flex flex-col sm:flex-row gap-2.5">
        <input
          type="text"
          value={groupNameInput}
          onChange={(event) => setGroupNameInput(event.target.value)}
          maxLength={48}
          disabled={!canUse || isSavingGroup}
          placeholder="My Family"
          aria-label="Family group name"
          className="w3d-input flex-1 min-h-[42px] px-3.5 rounded-xl bg-white/85 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-white"
          data-testid="family-group-name-input"
        />
        <button
          type="submit"
          disabled={!canUse || isSavingGroup || groupNameInput.trim().length < 2}
          className="w3d-btn-primary min-h-[42px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 shrink-0"
          data-testid="family-group-save-btn"
        >
          {isSavingGroup && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          <span>{group ? 'Update Group Name' : 'Create Family Group'}</span>
        </button>
      </form>
    );

    const renderParentTabs = () => {
      const activeTab = parentSection === 'invitations' ? 'invitations' : 'members';
      return (
        <div className="space-y-3" data-testid="family-parent-tabs">
          <div
            className="w3d-segmented-track relative isolate grid grid-cols-2 gap-1 rounded-2xl border border-white/70 dark:border-white/10 bg-white/55 dark:bg-white/[0.06] backdrop-blur-2xl p-1 shadow-lg shadow-slate-900/5"
            role="tablist"
            aria-label="Family sections"
          >
            <span
              aria-hidden="true"
              className="w3d-segmented-indicator pointer-events-none absolute left-1 top-1 bottom-1 z-0 w-[calc((100%-12px)/2)] rounded-xl border border-slate-300/80 dark:border-white/10 bg-gradient-to-br from-slate-200/95 to-blue-100/90 dark:from-white/16 dark:to-blue-400/10 backdrop-blur-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.8),0_3px_12px_rgba(59,130,246,0.16)] transition-transform duration-[460ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform"
              style={{ transform: `translateX(${activeTab === 'members' ? 0 : 100}%)` }}
            />
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'members'}
              onClick={() => openParentSection('members')}
              className={`relative z-10 min-h-[46px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-colors duration-300 ${activeTab === 'members' ? 'w3d-segmented-tab-active text-blue-700 dark:text-white' : 'w3d-segmented-tab-idle text-slate-600 dark:text-slate-300'}`}
              data-testid="family-parent-tab-members"
            >
              <span className="block">Members</span>
              <span className="text-[10px] opacity-70">{parentMemberships.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'invitations'}
              onClick={() => openParentSection('invitations')}
              className={`relative z-10 min-h-[46px] rounded-xl px-2 text-xs sm:text-sm font-semibold transition-colors duration-300 ${activeTab === 'invitations' ? 'w3d-segmented-tab-active text-blue-700 dark:text-white' : 'w3d-segmented-tab-idle text-slate-600 dark:text-slate-300'}`}
              data-testid="family-parent-tab-invitations"
            >
              <span className="block">Invitations</span>
              <span className="text-[10px] opacity-70">{outgoingInvitations.length}</span>
              {outgoingInvitations.length > 0 && (
                <span className="w3d-accent-dot absolute top-1.5 right-2 w-1.5 h-1.5 rounded-full bg-blue-500" />
              )}
            </button>
          </div>
        </div>
      );
    };

    return (
      <div
        className="w3d-screen h-full w-full overflow-y-auto bg-slate-50 dark:bg-slate-950"
        data-testid="family-parents-screen"
      >
        <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-[calc(66px+36px+env(safe-area-inset-bottom,0px))] md:py-7 space-y-4">
          {(parentSection === 'overview' || parentSection === 'members' || parentSection === 'invitations') ? (
            <>
              <div>
                <button
                  type="button"
                  onClick={() => {
                    onClearFeedback?.();
                    setParentSection('overview');
                    setView('hub');
                  }}
                  className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors"
                  data-testid="family-parents-back-btn"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Back to Family</span>
                </button>
                <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
                  For Parents
                </h1>
                <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
                  Manage your Family group, invitations, and accepted members&apos; live locations.
                </p>
              </div>

              {renderAuthGate()}
              {renderFeedback()}

              {/* Section A: Primary Family Group card */}
              <section
                aria-label="Family group"
                className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 sm:p-5 space-y-3.5"
                data-testid="family-group-card"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <span className="w3d-icon-badge w-10 h-10 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                      {group ? <ShieldCheck className="w-5 h-5" /> : <Users className="w-5 h-5" />}
                    </span>
                    <div className="min-w-0">
                      <p className="w3d-muted text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Family Group
                      </p>
                      <h2
                        className="mt-0.5 text-base sm:text-lg font-bold tracking-tight text-slate-900 dark:text-white truncate"
                        data-testid="family-group-card-name"
                      >
                        {group ? group.name : 'Create your Family group'}
                      </h2>
                      <p className="w3d-muted mt-0.5 text-xs text-slate-600 dark:text-slate-300">
                        {group
                          ? `${parentMemberships.length} ${parentMemberships.length === 1 ? 'member' : 'members'} · ${outgoingInvitations.length} pending ${outgoingInvitations.length === 1 ? 'invitation' : 'invitations'}`
                          : 'Set up your group to invite accounts by exact ChaTrack username.'}
                      </p>
                    </div>
                  </div>
                  {group && (
                    <span className="w3d-badge-success px-2.5 py-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-950/70 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 shrink-0">
                      Active
                    </span>
                  )}
                </div>

                {group ? (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => openParentSection('invitations')}
                      className="w3d-btn-primary min-h-[40px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5"
                      data-testid="family-group-invite-btn"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>Invite Member</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openParentSection('settings')}
                      className="w3d-btn-secondary min-h-[40px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center justify-center gap-1.5"
                      data-testid="family-group-manage-btn"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      <span>Manage Group</span>
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2.5 pt-1">
                    {renderGroupForm()}
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <span className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
                        You can also open username search anytime.
                      </span>
                      <button
                        type="button"
                        onClick={() => openParentSection('invitations')}
                        className="w3d-accent-link text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline shrink-0"
                        data-testid="family-group-invite-btn"
                      >
                        Go to Invitations
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {renderParentTabs()}

              {(parentSection === 'overview' || parentSection === 'members') && (
                <section
                  className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3"
                  data-testid="family-parents-members-view"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Accepted Family members
                    </h2>
                    {isLoadingLists ? (
                      <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                    ) : (
                      <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        {parentMemberships.length}
                      </span>
                    )}
                  </div>
                  {parentMemberships.length === 0 ? (
                    <div className="space-y-3">
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        Accepted members will appear here with one-way live map and Family chat shortcuts.
                      </p>
                      <button
                        type="button"
                        onClick={() => openParentSection('invitations')}
                        className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>Invite a ChaTrack user</span>
                      </button>
                    </div>
                  ) : (
                    <ul className="space-y-2.5" data-testid="family-parent-members-list">
                      {parentMemberships.map((member) => {
                        const memberName = member.peerDisplayName || `@${member.peerUsername}`;
                        const isPauseBusy = busyActionKey === `pause:${member.membershipId}`;
                        return (
                          <li
                            key={member.membershipId}
                            className="w3d-row-card p-3.5 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 space-y-3"
                            data-testid={`family-parent-member-${member.peerUserId}`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                  {memberName}
                                </p>
                                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                                  @{member.peerUsername} · Joined {formatExactTimestamp(member.joinedAt)}
                                </p>
                                {member.isLocationPaused && (
                                  <p className="w3d-muted mt-1 text-xs text-amber-700 dark:text-amber-300">
                                    Paused{member.locationPausedAt ? ` · ${formatExactTimestamp(member.locationPausedAt)}` : ''}. Resume whenever you want to receive fresh updates again.
                                  </p>
                                )}
                              </div>
                              {member.isLocationPaused ? (
                                <span
                                  className="w3d-status-warning px-2 py-0.5 rounded-lg bg-amber-100 dark:bg-amber-950/75 border border-amber-200 dark:border-amber-800/70 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
                                  data-testid={`family-member-paused-badge-${member.peerUserId}`}
                                >
                                  Location paused
                                </span>
                              ) : (
                                <span className="w3d-badge-success px-2 py-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-950/75 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                  One-way viewing active
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => onOpenFamilyMap(member.peerUserId)}
                                className="w3d-btn-primary min-h-[38px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center gap-1.5"
                                data-testid={`family-view-map-${member.peerUserId}`}
                              >
                                <MapPin className="w-3.5 h-3.5" />
                                <span>View Live Map</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void onOpenChatWithMember(member)}
                                className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5"
                                data-testid={`family-open-chat-${member.peerUserId}`}
                              >
                                <MessageCircle className="w-3.5 h-3.5" />
                                <span>Open Chat</span>
                              </button>
                              {onSetMemberLocationPaused && (
                                member.isLocationPaused ? (
                                  <button
                                    type="button"
                                    disabled={isPauseBusy}
                                    onClick={() => void onSetMemberLocationPaused(member.membershipId, false)}
                                    className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 disabled:opacity-50 text-xs font-semibold text-emerald-800 dark:text-emerald-200 inline-flex items-center gap-1.5"
                                    data-testid={`family-resume-member-${member.peerUserId}`}
                                  >
                                    {isPauseBusy ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Play className="w-3.5 h-3.5" />
                                    )}
                                    <span>{isPauseBusy ? 'Resuming…' : 'Resume Location'}</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isPauseBusy}
                                    onClick={() =>
                                      setPendingConfirm({
                                        kind: 'pause_member',
                                        membershipId: member.membershipId,
                                        peerLabel: memberName,
                                      })
                                    }
                                    className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/60 disabled:opacity-50 text-xs font-semibold text-amber-800 dark:text-amber-200 inline-flex items-center gap-1.5"
                                    data-testid={`family-pause-member-${member.peerUserId}`}
                                  >
                                    {isPauseBusy ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Pause className="w-3.5 h-3.5" />
                                    )}
                                    <span>{isPauseBusy ? 'Pausing…' : 'Pause Location'}</span>
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                disabled={busyActionKey === `member:${member.membershipId}`}
                                onClick={() =>
                                  setPendingConfirm({
                                    kind: 'remove_or_leave',
                                    membershipId: member.membershipId,
                                    mode: 'remove',
                                    peerLabel: memberName,
                                    groupName: member.groupName,
                                  })
                                }
                                className="w3d-btn-danger-soft min-h-[38px] px-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-900/60 text-xs font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1.5 ml-auto"
                                data-testid={`family-remove-member-${member.membershipId}`}
                              >
                                <span>Remove</span>
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}

              {parentSection === 'invitations' && (
                <div className="space-y-4" data-testid="family-parents-invitations-view">
                  <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                        Invite a ChaTrack user
                      </h2>
                      <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        Search by exact ChaTrack username to send a Family invitation.
                      </p>
                    </div>
                    <form onSubmit={(event) => void handleSearchSubmit(event)} className="flex flex-col sm:flex-row gap-2.5">
                      <div className="relative flex-1">
                        <Search className="w3d-muted w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={searchInput}
                          onChange={(event) => {
                            setSearchInput(event.target.value);
                            if (event.target.value.trim() === '') onClearSearch();
                          }}
                          disabled={!canUse || isSearching}
                          placeholder="Enter exact username"
                          aria-label="Search ChaTrack username for Family invite"
                          className="w3d-input w-full min-h-[42px] pl-9 pr-3.5 rounded-xl bg-white/85 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-white"
                          data-testid="family-search-input"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={!canUse || isSearching || searchInput.trim().length < 3}
                        className="w3d-btn-secondary min-h-[42px] px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center justify-center gap-2 shrink-0"
                        data-testid="family-search-btn"
                      >
                        {isSearching && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>Search</span>
                      </button>
                    </form>

                    {searchError && (
                      <div
                        role="alert"
                        className="w3d-status-danger p-2.5 rounded-xl bg-rose-50/85 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100"
                      >
                        {searchError}
                      </div>
                    )}

                    {!isSearching && !searchError && lastSearchedUsername && !searchResult && (
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400" data-testid="family-search-not-found">
                        No ChaTrack user found for @{lastSearchedUsername}.
                      </p>
                    )}

                    {searchResult && (
                      <div
                        className="w3d-row-card p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        data-testid="family-search-result"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                            {searchResult.displayName || `@${searchResult.username}`}
                          </p>
                          <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                            @{searchResult.username}
                          </p>
                        </div>
                        {searchResult.inviteStatus === 'self' ? (
                          <span className="w3d-badge-neutral px-2.5 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300">
                            Your account
                          </span>
                        ) : searchResult.inviteStatus === 'already_member' ? (
                          <span className="w3d-badge-success px-2.5 py-1 rounded-lg bg-emerald-100 dark:bg-emerald-950/70 text-xs font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1">
                            <UserCheck className="w-3.5 h-3.5" /> Already a member
                          </span>
                        ) : searchResult.inviteStatus === 'pending_invited' ? (
                          <span className="w3d-badge-accent px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/70 text-xs font-semibold text-amber-800 dark:text-amber-300 inline-flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5" /> Invitation pending
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={busyActionKey === `invite:${searchResult.userId}`}
                            onClick={() => void onSendInvite(searchResult.userId)}
                            className="w3d-btn-primary min-h-[40px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 shrink-0"
                            data-testid="family-send-invite-btn"
                          >
                            {busyActionKey === `invite:${searchResult.userId}` ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <UserPlus className="w-3.5 h-3.5" />
                            )}
                            <span>Send Family Invitation</span>
                          </button>
                        )}
                      </div>
                    )}
                  </section>

                  <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                        Pending outgoing invitations
                      </h2>
                      <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        {outgoingInvitations.length}
                      </span>
                    </div>
                    {outgoingInvitations.length === 0 ? (
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        No pending Family invitations.
                      </p>
                    ) : (
                      <ul className="space-y-2" data-testid="family-outgoing-invitations-list">
                        {outgoingInvitations.map((inv) => (
                          <li
                            key={inv.invitationId}
                            className="w3d-row-card p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                {inv.recipientDisplayName || `@${inv.recipientUsername}`}
                              </p>
                              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                                @{inv.recipientUsername} · Waiting for explicit consent
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={busyActionKey === `cancel:${inv.invitationId}`}
                              onClick={() => void onCancelInvite(inv.invitationId)}
                              className="w3d-btn-secondary min-h-[38px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 shrink-0"
                              data-testid={`family-cancel-invite-${inv.invitationId}`}
                            >
                              {busyActionKey === `cancel:${inv.invitationId}` ? 'Canceling…' : 'Cancel Invite'}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>
              )}


            </>
          ) : (
            <>
              <div>
                <button
                  type="button"
                  onClick={() => openParentSection('overview')}
                  className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors"
                  data-testid="family-parents-section-back-btn"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Back to For Parents</span>
                </button>
                <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
                  {parentSectionMeta[parentSection].title}
                </h1>
                <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
                  {parentSectionMeta[parentSection].description}
                </p>
              </div>

              {renderAuthGate()}
              {renderFeedback()}



              {parentSection === 'members' && (
                <section
                  className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3"
                  data-testid="family-parents-members-view"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Accepted Family members
                    </h2>
                    {isLoadingLists ? (
                      <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
                    ) : (
                      <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        {parentMemberships.length}
                      </span>
                    )}
                  </div>
                  {parentMemberships.length === 0 ? (
                    <div className="space-y-3">
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        Accepted members will appear here with one-way live map and Family chat shortcuts.
                      </p>
                      <button
                        type="button"
                        onClick={() => openParentSection('invitations')}
                        className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>Invite a ChaTrack user</span>
                      </button>
                    </div>
                  ) : (
                    <ul className="space-y-2.5" data-testid="family-parent-members-list">
                      {parentMemberships.map((member) => {
                        const memberName = member.peerDisplayName || `@${member.peerUsername}`;
                        const isPauseBusy = busyActionKey === `pause:${member.membershipId}`;
                        return (
                          <li
                            key={member.membershipId}
                            className="w3d-row-card p-3.5 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 space-y-3"
                            data-testid={`family-parent-member-${member.peerUserId}`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                  {memberName}
                                </p>
                                <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                                  @{member.peerUsername} · Joined {formatExactTimestamp(member.joinedAt)}
                                </p>
                                {member.isLocationPaused && (
                                  <p className="w3d-muted mt-1 text-xs text-amber-700 dark:text-amber-300">
                                    Paused{member.locationPausedAt ? ` · ${formatExactTimestamp(member.locationPausedAt)}` : ''}. Resume whenever you want to receive fresh updates again.
                                  </p>
                                )}
                              </div>
                              {member.isLocationPaused ? (
                                <span
                                  className="w3d-status-warning px-2 py-0.5 rounded-lg bg-amber-100 dark:bg-amber-950/75 border border-amber-200 dark:border-amber-800/70 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
                                  data-testid={`family-member-paused-badge-${member.peerUserId}`}
                                >
                                  Location paused
                                </span>
                              ) : (
                                <span className="w3d-badge-success px-2 py-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-950/75 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                  One-way viewing active
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => onOpenFamilyMap(member.peerUserId)}
                                className="w3d-btn-primary min-h-[38px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center gap-1.5"
                                data-testid={`family-view-map-${member.peerUserId}`}
                              >
                                <MapPin className="w-3.5 h-3.5" />
                                <span>View Live Map</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void onOpenChatWithMember(member)}
                                className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5"
                                data-testid={`family-open-chat-${member.peerUserId}`}
                              >
                                <MessageCircle className="w-3.5 h-3.5" />
                                <span>Open Chat</span>
                              </button>
                              {onSetMemberLocationPaused && (
                                member.isLocationPaused ? (
                                  <button
                                    type="button"
                                    disabled={isPauseBusy}
                                    onClick={() => void onSetMemberLocationPaused(member.membershipId, false)}
                                    className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 disabled:opacity-50 text-xs font-semibold text-emerald-800 dark:text-emerald-200 inline-flex items-center gap-1.5"
                                    data-testid={`family-resume-member-${member.peerUserId}`}
                                  >
                                    {isPauseBusy ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Play className="w-3.5 h-3.5" />
                                    )}
                                    <span>{isPauseBusy ? 'Resuming…' : 'Resume Location'}</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isPauseBusy}
                                    onClick={() =>
                                      setPendingConfirm({
                                        kind: 'pause_member',
                                        membershipId: member.membershipId,
                                        peerLabel: memberName,
                                      })
                                    }
                                    className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/60 disabled:opacity-50 text-xs font-semibold text-amber-800 dark:text-amber-200 inline-flex items-center gap-1.5"
                                    data-testid={`family-pause-member-${member.peerUserId}`}
                                  >
                                    {isPauseBusy ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Pause className="w-3.5 h-3.5" />
                                    )}
                                    <span>{isPauseBusy ? 'Pausing…' : 'Pause Location'}</span>
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                disabled={busyActionKey === `member:${member.membershipId}`}
                                onClick={() =>
                                  setPendingConfirm({
                                    kind: 'remove_or_leave',
                                    membershipId: member.membershipId,
                                    mode: 'remove',
                                    peerLabel: memberName,
                                    groupName: member.groupName,
                                  })
                                }
                                className="w3d-btn-danger-soft min-h-[38px] px-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-900/60 text-xs font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1.5 ml-auto"
                                data-testid={`family-remove-member-${member.membershipId}`}
                              >
                                <span>Remove</span>
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}

              {parentSection === 'invitations' && (
                <div className="space-y-4" data-testid="family-parents-invitations-view">
                  <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                        Invite a ChaTrack user
                      </h2>
                      <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        Search by exact ChaTrack username to send a Family invitation.
                      </p>
                    </div>
                    <form onSubmit={(event) => void handleSearchSubmit(event)} className="flex flex-col sm:flex-row gap-2.5">
                      <div className="relative flex-1">
                        <Search className="w3d-muted w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={searchInput}
                          onChange={(event) => {
                            setSearchInput(event.target.value);
                            if (event.target.value.trim() === '') onClearSearch();
                          }}
                          disabled={!canUse || isSearching}
                          placeholder="Enter exact username"
                          aria-label="Search ChaTrack username for Family invite"
                          className="w3d-input w-full min-h-[42px] pl-9 pr-3.5 rounded-xl bg-white/85 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-white"
                          data-testid="family-search-input"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={!canUse || isSearching || searchInput.trim().length < 3}
                        className="w3d-btn-secondary min-h-[42px] px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center justify-center gap-2 shrink-0"
                        data-testid="family-search-btn"
                      >
                        {isSearching && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>Search</span>
                      </button>
                    </form>

                    {searchError && (
                      <div
                        role="alert"
                        className="w3d-status-danger p-2.5 rounded-xl bg-rose-50/85 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-100"
                      >
                        {searchError}
                      </div>
                    )}

                    {!isSearching && !searchError && lastSearchedUsername && !searchResult && (
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400" data-testid="family-search-not-found">
                        No ChaTrack user found for @{lastSearchedUsername}.
                      </p>
                    )}

                    {searchResult && (
                      <div
                        className="w3d-row-card p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        data-testid="family-search-result"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                            {searchResult.displayName || `@${searchResult.username}`}
                          </p>
                          <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                            @{searchResult.username}
                          </p>
                        </div>
                        {searchResult.inviteStatus === 'self' ? (
                          <span className="w3d-badge-neutral px-2.5 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300">
                            Your account
                          </span>
                        ) : searchResult.inviteStatus === 'already_member' ? (
                          <span className="w3d-badge-success px-2.5 py-1 rounded-lg bg-emerald-100 dark:bg-emerald-950/70 text-xs font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1">
                            <UserCheck className="w-3.5 h-3.5" /> Already a member
                          </span>
                        ) : searchResult.inviteStatus === 'pending_invited' ? (
                          <span className="w3d-badge-accent px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/70 text-xs font-semibold text-amber-800 dark:text-amber-300 inline-flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5" /> Invitation pending
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={busyActionKey === `invite:${searchResult.userId}`}
                            onClick={() => void onSendInvite(searchResult.userId)}
                            className="w3d-btn-primary min-h-[40px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 shrink-0"
                            data-testid="family-send-invite-btn"
                          >
                            {busyActionKey === `invite:${searchResult.userId}` ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <UserPlus className="w-3.5 h-3.5" />
                            )}
                            <span>Send Family Invitation</span>
                          </button>
                        )}
                      </div>
                    )}
                  </section>

                  <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                        Pending outgoing invitations
                      </h2>
                      <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        {outgoingInvitations.length}
                      </span>
                    </div>
                    {outgoingInvitations.length === 0 ? (
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        No pending Family invitations.
                      </p>
                    ) : (
                      <ul className="space-y-2" data-testid="family-outgoing-invitations-list">
                        {outgoingInvitations.map((inv) => (
                          <li
                            key={inv.invitationId}
                            className="w3d-row-card p-3 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                {inv.recipientDisplayName || `@${inv.recipientUsername}`}
                              </p>
                              <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                                @{inv.recipientUsername} · Waiting for explicit consent
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={busyActionKey === `cancel:${inv.invitationId}`}
                              onClick={() => void onCancelInvite(inv.invitationId)}
                              className="w3d-btn-secondary min-h-[38px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 shrink-0"
                              data-testid={`family-cancel-invite-${inv.invitationId}`}
                            >
                              {busyActionKey === `cancel:${inv.invitationId}` ? 'Canceling…' : 'Cancel Invite'}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>
              )}

              {parentSection === 'settings' && (
                <div className="space-y-4" data-testid="family-parents-settings-view">
                  <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                        Your Family group
                      </h2>
                      {group && (
                        <span className="w3d-badge-success px-2 py-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-950/70 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                          Active
                        </span>
                      )}
                    </div>
                    {renderGroupForm()}
                    {group && (
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        Created {formatExactTimestamp(group.createdAt)} · {parentMemberships.length}{' '}
                        {parentMemberships.length === 1 ? 'accepted member' : 'accepted members'}
                      </p>
                    )}
                  </section>

                  <div
                    role="note"
                    className="w3d-status-info px-3.5 py-2.5 rounded-2xl bg-blue-50/75 dark:bg-blue-950/45 border border-blue-200/70 dark:border-blue-800/60 text-xs text-blue-950 dark:text-blue-100 flex items-start gap-2.5"
                    data-testid="family-parents-non-claim-notice"
                  >
                    <Info className="w-4 h-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
                    <span>
                      {FAMILY_CONSENT_NON_CLAIM} One-way viewing starts only after the invited person
                      accepts the Family consent screen.
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <ConfirmDialog
          open={pendingConfirm !== null}
          title={
            pendingConfirm?.kind === 'pause_member'
              ? `Pause Family location for ${pendingConfirm.peerLabel}?`
              : 'Remove Family member?'
          }
          description={
            pendingConfirm?.kind === 'pause_member'
              ? `Temporarily pause Family location updates from ${pendingConfirm.peerLabel}? Stored coordinates will be hidden, Family membership and chat remain active, and you can resume at any time.`
              : pendingConfirm?.kind === 'remove_or_leave'
                ? `Remove ${pendingConfirm.peerLabel} from ${pendingConfirm.groupName}? Their one-way Family location authorization will be revoked immediately.`
                : ''
          }
          confirmLabel={pendingConfirm?.kind === 'pause_member' ? 'Pause Location' : 'Remove member'}
          destructive={pendingConfirm?.kind === 'remove_or_leave'}
          onCancel={() => setPendingConfirm(null)}
          onConfirm={() => {
            const action = pendingConfirm;
            setPendingConfirm(null);
            if (!action) return;
            if (action.kind === 'pause_member') {
              void onSetMemberLocationPaused?.(action.membershipId, true);
            } else {
              void onRemoveOrLeaveMember(action.membershipId, action.mode);
            }
          }}
        />
      </div>
    );
  }

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto bg-slate-50 dark:bg-slate-950"
      data-testid="family-kids-screen"
    >
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-[calc(66px+36px+env(safe-area-inset-bottom,0px))] md:py-7 space-y-4">
        <div>
          <button
            type="button"
            onClick={() => {
              onClearFeedback?.();
              setView('hub');
            }}
            className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors"
            data-testid="family-kids-back-btn"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Family</span>
          </button>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            For Kids
          </h1>
          <p className="w3d-canvas-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
            Review Family invitations and manage active one-way location sharing.
          </p>
        </div>

        {renderAuthGate()}
        {renderFeedback()}

        <div
          role="note"
          className="w3d-status-info px-3.5 py-2.5 rounded-2xl bg-blue-50/75 dark:bg-blue-950/45 border border-blue-200/70 dark:border-blue-800/60 text-xs text-blue-950 dark:text-blue-100 flex items-start gap-2.5"
        >
          <Info className="w-4 h-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
          <span>
            {FAMILY_CONSENT_NON_CLAIM} Joining shares your available location one-way with the
            inviter only and does not show you their location automatically.
          </span>
        </div>

        <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Incoming Family invitations
            </h2>
            {isLoadingLists ? (
              <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
            ) : (
              <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                {incomingInvitations.length}
              </span>
            )}
          </div>
          {incomingInvitations.length === 0 ? (
            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
              You have no pending Family invitations right now.
            </p>
          ) : (
            <ul className="space-y-2.5" data-testid="family-incoming-invitations-list">
              {incomingInvitations.map((inv) => {
                const inviterName = inv.inviterDisplayName || `@${inv.inviterUsername}`;
                return (
                  <li
                    key={inv.invitationId}
                    className="w3d-row-card p-3.5 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 space-y-2.5"
                    data-testid={`family-incoming-invite-${inv.invitationId}`}
                  >
                    <div>
                      <p className="text-sm font-semibold text-slate-900 dark:text-white">
                        {inv.groupName}
                      </p>
                      <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                        Invited by {inviterName} (@{inv.inviterUsername})
                      </p>
                    </div>
                    <p className="w3d-muted text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      Review the required Family consent disclosures before joining. Declining leaves
                      your location unshared.
                    </p>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={busyActionKey === `decline:${inv.invitationId}`}
                        onClick={() => void onDeclineInvite(inv.invitationId)}
                        className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-800 dark:text-slate-100"
                        data-testid={`family-decline-invite-${inv.invitationId}`}
                      >
                        {busyActionKey === `decline:${inv.invitationId}` ? 'Declining…' : 'Decline'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onClearFeedback?.();
                          setReviewingInviteId(inv.invitationId);
                        }}
                        className="w3d-btn-primary min-h-[38px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white"
                        data-testid={`family-review-invite-${inv.invitationId}`}
                      >
                        Review & Join
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="w3d-card rounded-3xl bg-white/80 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Active Family memberships
            </h2>
            <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
              {kidMemberships.length}
            </span>
          </div>

          {kidMemberships.length > 0 && (() => {
            const allKidPaused = kidMemberships.every((item) => item.isLocationPaused);
            return (
              <div
                className={`p-3 rounded-2xl border text-xs space-y-1 ${
                  allKidPaused || publisherError || publisherGpsStage === 'permission_denied'
                    ? 'w3d-status-warning bg-amber-50/85 dark:bg-amber-950/45 border-amber-200 dark:border-amber-800 text-amber-950 dark:text-amber-100'
                    : 'w3d-status-success bg-emerald-50/80 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-950 dark:text-emerald-100'
                }`}
                data-testid="family-kid-publisher-status"
              >
                <p className="font-semibold">
                  {allKidPaused
                    ? 'Family location updates paused by organizer'
                    : publisherGpsStage === 'permission_denied'
                      ? 'Location permission needed for Family updates'
                      : publisherGpsStage === 'active'
                        ? 'Live Family location publishing active'
                        : isPublishing
                          ? 'Preparing Family location updates…'
                          : 'Family location sharing ready'}
                </p>
                <p className="opacity-85">
                  {allKidPaused
                    ? 'Your Family organizer paused ongoing Family location updates. Family membership and Family chat remain active.'
                    : publisherError
                      ? publisherError
                      : lastPublishedAt
                        ? `Last uploaded fix: ${formatExactTimestamp(lastPublishedAt)}`
                        : 'Waiting for first valid GPS fix while sharing is active.'}
                </p>
              </div>
            );
          })()}

          {kidMemberships.length === 0 ? (
            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
              You have not joined any Family groups yet.
            </p>
          ) : (
            <ul className="space-y-2.5" data-testid="family-kid-memberships-list">
              {kidMemberships.map((membership) => {
                const organizerName = membership.peerDisplayName || `@${membership.peerUsername}`;
                return (
                  <li
                    key={membership.membershipId}
                    className="w3d-row-card p-3.5 rounded-2xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 space-y-3"
                    data-testid={`family-kid-membership-${membership.membershipId}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                          {membership.groupName}
                        </p>
                        <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400">
                          Organizer: {organizerName} (@{membership.peerUsername}) · Joined{' '}
                          {formatExactTimestamp(membership.joinedAt)}
                        </p>
                      </div>
                      {membership.isLocationPaused ? (
                        <span
                          className="w3d-status-warning px-2 py-0.5 rounded-lg bg-amber-100 dark:bg-amber-950/75 border border-amber-200 dark:border-amber-800/70 text-[11px] font-semibold text-amber-800 dark:text-amber-200"
                          data-testid={`family-kid-paused-badge-${membership.membershipId}`}
                        >
                          Location paused by organizer
                        </span>
                      ) : (
                        <span className="w3d-badge-success px-2 py-0.5 rounded-lg bg-emerald-100 dark:bg-emerald-950/75 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                          Sharing your location (one-way)
                        </span>
                      )}
                    </div>
                    <p className="w3d-muted text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                      {membership.isLocationPaused
                        ? `${organizerName} paused ongoing Family location updates. Your membership and Family chat remain active, and only the Family organizer can resume updates.`
                        : `${organizerName} can view your available location. You do not automatically see theirs — use Open Chat to request a separate normal live-location share if needed.`}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void onOpenChatWithMember(membership)}
                        className="w3d-btn-secondary min-h-[38px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5"
                        data-testid={`family-kid-chat-${membership.peerUserId}`}
                      >
                        <MessageCircle className="w-3.5 h-3.5" />
                        <span>Open Chat</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyActionKey === `member:${membership.membershipId}`}
                        onClick={() =>
                          setPendingConfirm({
                            kind: 'remove_or_leave',
                            membershipId: membership.membershipId,
                            mode: 'leave',
                            peerLabel: organizerName,
                            groupName: membership.groupName,
                          })
                        }
                        className="w3d-btn-danger-soft min-h-[38px] px-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-900/60 text-xs font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1.5 ml-auto"
                        data-testid={`family-leave-member-${membership.membershipId}`}
                      >
                        <ShieldAlert className="w-3.5 h-3.5" />
                        <span>Leave Family</span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={pendingConfirm?.kind === 'remove_or_leave'}
        title="Leave Family group?"
        description={
          pendingConfirm?.kind === 'remove_or_leave'
            ? `Leave ${pendingConfirm.groupName} and stop sharing your live location with ${pendingConfirm.peerLabel}? Family membership and location-sharing permissions can be revoked here, subject to guardian or age-related safeguards where applicable.`
            : ''
        }
        confirmLabel="Leave Family"
        destructive
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => {
          const action = pendingConfirm;
          setPendingConfirm(null);
          if (!action || action.kind !== 'remove_or_leave') return;
          void onRemoveOrLeaveMember(action.membershipId, action.mode);
        }}
      />
    </div>
  );
};
