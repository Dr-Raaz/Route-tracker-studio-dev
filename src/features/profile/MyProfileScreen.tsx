import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  ChevronRight,
  CircleUserRound,
  LogOut,
  MapPin,
  Palette,
  Pencil,
  Settings as SettingsIcon,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { SettingsScreen } from '../settings/SettingsScreen';
import { AppearanceThemeSettings } from '../settings/AppearanceThemeSettings';
import { FamilyScreen, type FamilyScreenView } from '../family/FamilyScreen';
import { ProfileAuthCard } from './ProfileAuthCard';
import { ProfileEditor } from './ProfileEditor';
import type { FamilyFeedback, FamilyPublisherGpsStage } from '../../hooks/useFamily';
import type { UsernameAvailabilityResult } from '../../services/auth/authService';
import type { AuthState } from '../../services/auth/authState';
import type {
  FamilyGroup,
  FamilyInvitation,
  FamilyInviteCandidate,
  FamilyMembership,
} from '../../services/family/familyService';
import type { TrackingStateSnapshot } from '../../services/gps/TrackingEngine';
import type { GpsPermissionStatus } from '../../types/gps';
import type { AppSettings } from '../../types/settings';
import { formatDateShort } from '../../utils/format';
import { isNativeAndroidApp } from '../../utils/platform';
import { ChaTrackEmblem } from '../../components/ChaTrackBrand';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';

type ProfileSection =
  | 'overview'
  | 'family'
  | 'settings'
  | 'theme'
  | 'privacy'
  | 'sharing'
  | 'notifications';

export interface FamilyProfileSectionProps {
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
  permissionStatus?: GpsPermissionStatus;
  lastPublishedAt?: string | null;
  publisherError?: string | null;
  publisherRetrying?: boolean;
  initialView?: FamilyScreenView;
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
}

interface MyProfileScreenProps {
  settings: AppSettings;
  journeyCount: number;
  tracking: TrackingStateSnapshot;
  persistenceError: string | null;
  auth: AuthState;
  authBusy: boolean;
  openFamilySignal?: number;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onImportGpxFile: (xmlText: string, fileName: string) => Promise<void>;
  onClearAllData: () => Promise<void>;
  onSendOtp: (email: string) => Promise<boolean>;
  onVerifyOtp: (email: string, token: string) => Promise<boolean>;
  onCheckUsernameAvailability?: (username: string) => Promise<UsernameAvailabilityResult>;
  onSaveProfile: (profile: { username: string; displayName: string }) => Promise<boolean>;
  onSignOut: () => Promise<boolean>;
  onRetryProfileLoad: () => Promise<boolean>;
  onClearAuthError?: () => void;
  family?: FamilyProfileSectionProps;
}

const PreferenceRow: React.FC<{
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description: string;
  testId?: string;
  onClick: () => void;
}> = ({ icon: Icon, title, description, testId, onClick }) => (
  <button type="button" onClick={onClick} data-testid={testId} className="w3d-list-row w-full min-h-[64px] px-3 py-2.5 flex items-center gap-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors">
    <span className="w3d-icon-badge w-8 h-8 rounded-xl bg-blue-50/80 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
      <Icon className="w-4 h-4" />
    </span>
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-semibold text-slate-900 dark:text-white">{title}</span>
      <span className="w3d-muted block mt-0.5 text-xs text-slate-500 dark:text-slate-400">{description}</span>
    </span>
    <ChevronRight className="w3d-muted w-4 h-4 text-slate-400 shrink-0" />
  </button>
);

function ProfileSubsection({ section, onBack, permissionStatus, settings, onUpdateSettings }: {
  section: Exclude<ProfileSection, 'overview' | 'family' | 'settings' | 'theme'>;
  onBack: () => void;
  permissionStatus: GpsPermissionStatus;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}) {
  const content = {
    privacy: {
      title: 'Privacy & Permissions',
      description: 'Review device permissions and how location information is used.',
      icon: ShieldCheck,
    },
    sharing: {
      title: 'Location Sharing Settings',
      description: 'Choose who can see your location and when sharing is active.',
      icon: MapPin,
    },
    notifications: {
      title: 'Notifications',
      description: 'Manage friend requests and conversation notifications.',
      icon: Bell,
    },
  }[section];
  const Icon = content.icon;
  const soundsEnabled = !settings.muteNotificationSounds;

  return (
    <div className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-50 dark:bg-slate-950" data-testid={`profile-${section}-screen`}>
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-4 md:py-7 space-y-4">
        <div>
          <button type="button" onClick={onBack} className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors">
            <ArrowLeft className="w-4 h-4" />
            <span>Back to My Profile</span>
          </button>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">{content.title}</h1>
          <p className="w3d-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">{content.description}</p>
        </div>

        <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 space-y-3">
          <div className="flex items-center gap-2">
            <Icon className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{section === 'privacy' ? 'Device location permission' : section === 'sharing' ? 'Sharing status' : 'Notification preferences'}</h2>
          </div>
          {section === 'privacy' && (
            <>
              <div className="flex items-center justify-between gap-4 py-2">
                <span className="w3d-muted text-xs text-slate-600 dark:text-slate-400">Device location permission</span>
                <span className="text-xs font-medium capitalize text-slate-800 dark:text-slate-100">{permissionStatus}</span>
              </div>
              <p className="w3d-muted text-xs leading-relaxed text-slate-500 dark:text-slate-400">ChaTrack requests location only when you tap locate, start recording a journey, or participate in an accepted live location-sharing session. Browser or Android permission controls are managed by your device settings.</p>
            </>
          )}
          {section === 'sharing' && (
            <div className="space-y-2.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              <p>
                Opt-in live location sharing with connected friends is available inside any friend&apos;s Chat conversation. No friend can see your position unless you send or accept a sharing request, and you can pause or end an active session at any time.
              </p>
              <p className="w3d-muted text-slate-500 dark:text-slate-400">
                {isNativeAndroidApp()
                  ? 'Live coordinates are cleared automatically when a session ends or expires. Recorded journeys remain stored locally on this device via the native Android tracking service and local storage (cloud route sync is not enabled in this version).'
                  : 'Live coordinates are cleared automatically when a session ends or expires. Recorded journeys remain stored locally on this device (cloud route sync is not enabled in this version; background GPS service runs on the native Android app).'}
              </p>
            </div>
          )}
          {section === 'notifications' && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-1">
              <div className="space-y-1">
                <p className="text-xs font-semibold text-slate-900 dark:text-white">Notification Sounds</p>
                <p className="w3d-muted text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                  Play distinct subtle chimes for incoming chat messages and new friend requests. Visual indicators in navigation remain active when sounds are muted.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={soundsEnabled}
                aria-label="Notification sounds"
                data-testid="toggle-notification-sounds-profile"
                onClick={() => onUpdateSettings({ muteNotificationSounds: soundsEnabled })}
                className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  soundsEnabled
                    ? 'w3d-btn-primary bg-blue-600 hover:bg-blue-700 text-white'
                    : 'w3d-btn-secondary bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100'
                }`}
              >
                {soundsEnabled ? 'Sounds: ON' : 'Sounds: Muted'}
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export const MyProfileScreen: React.FC<MyProfileScreenProps> = ({
  settings,
  journeyCount,
  tracking,
  persistenceError,
  auth,
  authBusy,
  openFamilySignal = 0,
  onUpdateSettings,
  onImportGpxFile,
  onClearAllData,
  onSendOtp,
  onVerifyOtp,
  onCheckUsernameAvailability,
  onSaveProfile,
  onSignOut,
  onRetryProfileLoad,
  onClearAuthError,
  family,
}) => {
  const [section, setSection] = useState<ProfileSection>('overview');
  const [isEditingProfile, setIsEditingProfile] = useState(false);
  const lastHandledFamilySignalRef = useRef(0);

  useEffect(() => {
    if (openFamilySignal > 0 && openFamilySignal !== lastHandledFamilySignalRef.current) {
      lastHandledFamilySignalRef.current = openFamilySignal;
      setIsEditingProfile(false);
      setSection('family');
    }
  }, [openFamilySignal]);

  useAndroidBackHandler(() => {
    if (isEditingProfile) {
      setIsEditingProfile(false);
      onClearAuthError?.();
      return true;
    }
    if (section !== 'overview' && section !== 'family') {
      setSection('overview');
      return true;
    }
    return false;
  }, true, 10);

  if (section === 'family') {
    return (
      <FamilyScreen
        auth={auth}
        group={family?.group ?? null}
        incomingInvitations={family?.incomingInvitations ?? []}
        outgoingInvitations={family?.outgoingInvitations ?? []}
        parentMemberships={family?.parentMemberships ?? []}
        kidMemberships={family?.kidMemberships ?? []}
        isLoadingLists={family?.isLoadingLists ?? false}
        searchResult={family?.searchResult ?? null}
        lastSearchedUsername={family?.lastSearchedUsername ?? ''}
        isSearching={family?.isSearching ?? false}
        searchError={family?.searchError ?? null}
        busyActionKey={family?.busyActionKey ?? null}
        feedback={family?.feedback ?? null}
        isPublishing={family?.isPublishing ?? false}
        publisherGpsStage={family?.publisherGpsStage ?? 'idle'}
        permissionStatus={family?.permissionStatus}
        lastPublishedAt={family?.lastPublishedAt ?? null}
        publisherError={family?.publisherError ?? null}
        publisherRetrying={family?.publisherRetrying ?? false}
        initialView={family?.initialView}
        onCreateOrRenameGroup={family?.onCreateOrRenameGroup ?? (async () => null)}
        onSearchCandidate={family?.onSearchCandidate ?? (async () => undefined)}
        onClearSearch={family?.onClearSearch ?? (() => undefined)}
        onSendInvite={family?.onSendInvite ?? (async () => false)}
        onCancelInvite={family?.onCancelInvite ?? (async () => false)}
        onAcceptInviteWithConsent={family?.onAcceptInviteWithConsent ?? (async () => false)}
        onDeclineInvite={family?.onDeclineInvite ?? (async () => false)}
        onRemoveOrLeaveMember={family?.onRemoveOrLeaveMember ?? (async () => false)}
        onSetMemberLocationPaused={family?.onSetMemberLocationPaused}
        onOpenFamilyMap={family?.onOpenFamilyMap ?? (() => undefined)}
        onOpenChatWithMember={family?.onOpenChatWithMember ?? (() => undefined)}
        onClearFeedback={family?.onClearFeedback}
        onBack={() => setSection('overview')}
      />
    );
  }

  if (section === 'settings') {
    return (
      <SettingsScreen
        settings={settings}
        journeyCount={journeyCount}
        isRecording={tracking.activeJourneyId !== null || tracking.phase === 'requesting-permission'}
        persistenceError={persistenceError}
        onUpdateSettings={onUpdateSettings}
        onImportGpxFile={onImportGpxFile}
        onClearAllData={onClearAllData}
        onBack={() => setSection('overview')}
      />
    );
  }

  if (section === 'theme') {
    return (
      <div className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-50 dark:bg-slate-950" data-testid="profile-theme-screen">
        <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-4 md:py-7 space-y-4">
          <div>
            <button type="button" onClick={() => setSection('overview')} className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors">
              <ArrowLeft className="w-4 h-4" />
              <span>Back to My Profile</span>
            </button>
            <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">Appearance / Theme</h1>
            <p className="w3d-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">Choose between the Liquid Glass and 3D Theme systems.</p>
          </div>
          <AppearanceThemeSettings settings={settings} onUpdateSettings={onUpdateSettings} />
        </div>
      </div>
    );
  }

  if (section !== 'overview') {
    return (
      <ProfileSubsection
        section={section}
        onBack={() => setSection('overview')}
        permissionStatus={tracking.permissionStatus}
        settings={settings}
        onUpdateSettings={onUpdateSettings}
      />
    );
  }

  const saveProfile = async (profile: { username: string; displayName: string }) => {
    const saved = await onSaveProfile(profile);
    if (saved) setIsEditingProfile(false);
    return saved;
  };

  return (
    <div className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-50 dark:bg-slate-950" data-testid="my-profile-screen">
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-4 md:py-7 space-y-4">
        <div className="flex items-center gap-3">
          <ChaTrackEmblem className="w-10 h-10 rounded-xl" />
          <div>
            <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">My Profile</h1>
            <p className="w3d-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">Your ChaTrack account and app preferences.</p>
          </div>
        </div>

        {auth.phase === 'configuration-error' && (
          <div role="alert" className="w3d-status-danger px-3 py-2.5 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-sm text-rose-900 dark:text-rose-100" data-testid="auth-configuration-error">
            {auth.error}
          </div>
        )}

        {auth.phase === 'loading' && (
          <div role="status" className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-xl border border-white/70 dark:border-white/10 p-3.5 text-sm shadow-md text-slate-600 dark:text-slate-400">
            Restoring your sign-in and profile…
          </div>
        )}

        {auth.phase === 'error' && auth.userId && (
          <div className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 p-3.5 space-y-2.5 shadow-lg">
            <div role="alert" className="w3d-danger-text text-sm text-rose-800 dark:text-rose-200">{auth.error}</div>
            <button type="button" disabled={authBusy} onClick={() => void onRetryProfileLoad()} className="w3d-btn-secondary min-h-[40px] px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-xs font-medium transition-colors">Retry profile load</button>
          </div>
        )}

        {auth.phase === 'error' && !auth.userId && (
          <ProfileAuthCard state={auth} isBusy={authBusy} onSendOtp={onSendOtp} onVerifyOtp={onVerifyOtp} onClearError={onClearAuthError} />
        )}

        {auth.phase === 'signed-out' && (
          <ProfileAuthCard state={auth} isBusy={authBusy} onSendOtp={onSendOtp} onVerifyOtp={onVerifyOtp} onClearError={onClearAuthError} />
        )}

        {auth.phase === 'profile-setup' && (
          <ProfileEditor email={auth.email} isBusy={authBusy} error={auth.error} onCheckUsernameAvailability={onCheckUsernameAvailability} onSave={saveProfile} />
        )}

        {auth.phase === 'authenticated' && isEditingProfile && auth.profile && (
          <ProfileEditor profile={auth.profile} email={auth.email} isBusy={authBusy} error={auth.error} onCheckUsernameAvailability={onCheckUsernameAvailability} onSave={saveProfile} onCancel={() => { setIsEditingProfile(false); onClearAuthError?.(); }} />
        )}

        {auth.phase !== 'loading' && auth.phase !== 'configuration-error' && auth.phase !== 'profile-setup' && auth.phase !== 'error' && auth.phase !== 'authenticated' && (
          <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 sm:p-4">
          <div className="flex flex-col sm:flex-row sm:items-center gap-4">
            <div className="w3d-icon-badge w-14 h-14 rounded-full bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 border border-blue-100 dark:border-blue-900 flex items-center justify-center shrink-0" aria-label="Profile picture not set">
              <CircleUserRound className="w-9 h-9" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Local profile</h2>
              <p className="w3d-muted mt-0.5 text-sm text-slate-500 dark:text-slate-400">No account is connected</p>
            </div>
            <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400">Local only</span>
          </div>
          <div className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-slate-100 dark:border-slate-800 pt-4">
            <div><p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Display name</p><p className="mt-1 text-sm text-slate-700 dark:text-slate-200">Not set</p></div>
            <div><p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Username</p><p className="w3d-muted mt-1 text-sm text-slate-500 dark:text-slate-400">Available with accounts</p></div>
            <div><p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Email</p><p className="w3d-muted mt-1 text-sm text-slate-500 dark:text-slate-400">Not connected</p></div>
          </div>
          </section>
        )}

        {auth.phase === 'authenticated' && auth.profile && !isEditingProfile && (
          <>
            <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 sm:p-4">
              <div className="flex flex-col sm:flex-row sm:items-center gap-4">
                <div className="w3d-icon-badge w-14 h-14 rounded-full bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 border border-blue-100 dark:border-blue-900 flex items-center justify-center shrink-0" aria-label="Profile picture not set">
                  <CircleUserRound className="w-9 h-9" />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{auth.profile.display_name || auth.profile.username}</h2>
                  <p className="w3d-muted mt-0.5 text-sm text-slate-500 dark:text-slate-400">@{auth.profile.username}</p>
                </div>
                <button type="button" onClick={() => { onClearAuthError?.(); setIsEditingProfile(true); }} className="w3d-btn-secondary min-h-[40px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-medium flex items-center justify-center gap-2 transition-colors">
                  <Pencil className="w-3.5 h-3.5" />
                  Edit Profile
                </button>
              </div>
              <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 border-t border-slate-100 dark:border-slate-800 pt-4">
                <div><p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Display name</p><p className="mt-1 text-sm text-slate-700 dark:text-slate-200">{auth.profile.display_name || 'Not set'}</p></div>
                <div><p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Username</p><p className="mt-1 text-sm text-slate-700 dark:text-slate-200">@{auth.profile.username}</p></div>
                <div><p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Email</p><p className="mt-1 text-sm text-slate-700 dark:text-slate-200 break-all">{auth.email || 'Verified account'}</p></div>
                <div>
                  <p className="w3d-muted text-[11px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">Profile created</p>
                  <p className="mt-1 text-sm text-slate-700 dark:text-slate-200">
                    {Number.isFinite(Date.parse(auth.profile.created_at))
                      ? formatDateShort(Date.parse(auth.profile.created_at))
                      : '—'}
                  </p>
                </div>
              </div>
            </section>
            {auth.error && <div role="alert" className="w3d-status-danger px-3 py-2.5 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-sm text-rose-900 dark:text-rose-100">{auth.error}</div>}
          </>
        )}

        <section className="w3d-card rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden" aria-label="Profile and application settings">
          <PreferenceRow
            icon={Users}
            title="Family"
            description={
              family && family.incomingInvitations.length > 0
                ? `${family.incomingInvitations.length} pending Family ${family.incomingInvitations.length === 1 ? 'invitation' : 'invitations'} · For Parents & For Kids`
                : 'For Parents & For Kids · One-way safety sharing'
            }
            testId="profile-family-row"
            onClick={() => setSection('family')}
          />
          <PreferenceRow
            icon={Palette}
            title="Appearance / Theme"
            description={settings.visualTheme === '3d' ? '3D Theme (Soft Neumorphism)' : 'Liquid Glass (Default)'}
            onClick={() => setSection('theme')}
          />
          <PreferenceRow icon={SettingsIcon} title="Settings" description="Appearance, map theme, units, and local GPX data" onClick={() => setSection('settings')} />
          <PreferenceRow icon={ShieldCheck} title="Privacy & Permissions" description="Device location permission and privacy information" onClick={() => setSection('privacy')} />
          <PreferenceRow icon={MapPin} title="Location Sharing Settings" description="Opt-in friend chat sharing and local route privacy" onClick={() => setSection('sharing')} />
          <PreferenceRow icon={Bell} title="Notifications" description="Notification sounds and alert preferences" onClick={() => setSection('notifications')} />
        </section>

        <section className="w3d-card rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <LogOut className="w3d-muted w-4 h-4 text-slate-500 dark:text-slate-400" />
            <div>
              <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">Log Out</p>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">{auth.userId ? 'Sign out of this ChaTrack account.' : 'No account is signed in on this device.'}</p>
            </div>
          </div>
          <button type="button" disabled={!auth.userId || authBusy || auth.phase === 'configuration-error'} onClick={() => void onSignOut()} className="w3d-btn-secondary min-h-[40px] px-4 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-xs font-medium transition-colors">{authBusy ? 'Working…' : auth.userId ? 'Log Out' : 'Unavailable'}</button>
        </section>
      </div>
    </div>
  );
};
