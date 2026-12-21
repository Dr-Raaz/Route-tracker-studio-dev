import React, { useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  HardDrive,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
} from 'lucide-react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import type { AppSettings, DistanceUnit, ThemeMode } from '../../types/settings';
import { isNativeAndroidApp } from '../../utils/platform';
import { AppearanceThemeSettings } from './AppearanceThemeSettings';

interface SettingsScreenProps {
  settings: AppSettings;
  journeyCount: number;
  isRecording: boolean;
  persistenceError: string | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onImportGpxFile: (xmlText: string, fileName: string) => Promise<void>;
  onClearAllData: () => Promise<void>;
  onBack?: () => void;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  settings,
  journeyCount,
  isRecording,
  persistenceError,
  onUpdateSettings,
  onImportGpxFile,
  onClearAllData,
  onBack,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const isNativeAndroid = isNativeAndroidApp();

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const text = await file.text();
      await onImportGpxFile(text, file.name);
      setStatusMsg(`Imported "${file.name}" into local IndexedDB storage.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import GPX file.');
    }
  };

  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-50 dark:bg-slate-950"
      data-testid="settings-screen"
    >
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[calc(10mm+16px)] pb-4 sm:py-7 space-y-4">
        <div>
          {onBack && (
            <button type="button" onClick={onBack} className="w3d-btn-ghost mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-2 transition-colors">
              <ArrowLeft className="w-4 h-4" />
              <span>Back to My Profile</span>
            </button>
          )}
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
            Settings &amp; Local Storage
          </h1>
          <p className="w3d-muted mt-0.5 text-xs sm:text-sm text-slate-600 dark:text-slate-400">
            Privacy-first configuration. All journey data remains exclusively on this device.
          </p>
        </div>

        {statusMsg && (
          <div
            role="status"
            className="w3d-status-success px-3 py-2.5 rounded-2xl bg-emerald-50/75 dark:bg-emerald-950/60 backdrop-blur-xl border border-emerald-200/70 dark:border-emerald-800/60 text-sm text-emerald-900 dark:text-emerald-100 flex items-center gap-2"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{statusMsg}</span>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="w3d-status-danger px-3 py-2.5 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-sm text-rose-900 dark:text-rose-100"
          >
            {errorMsg}
          </div>
        )}

        {persistenceError && (
          <div role="alert" className="w3d-status-danger px-3 py-2.5 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-sm text-rose-900 dark:text-rose-100">
            Settings could not be saved to local storage: {persistenceError}
          </div>
        )}

        {/* Appearance & Themes */}
        <AppearanceThemeSettings
          settings={settings}
          onUpdateSettings={onUpdateSettings}
        />

        {/* Display & Units */}
        <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg divide-y divide-white/60 dark:divide-white/10">
          <div className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Map &amp; Interface Theme
              </h2>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Switches between OpenStreetMap light tiles and CARTO dark tiles.
              </p>
            </div>
            <div
              className="w3d-segmented-track flex items-center gap-1 p-1 rounded-2xl bg-white/55 dark:bg-slate-900/65 backdrop-blur-xl border border-white/60 dark:border-white/10 self-start sm:self-center"
              role="group"
              aria-label="Map theme"
            >
              {(['light', 'dark'] as ThemeMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onUpdateSettings({ theme: mode })}
                  aria-pressed={settings.theme === mode}
                  className={`min-h-[36px] px-3.5 rounded-xl text-xs font-medium capitalize transition-colors ${
                    settings.theme === mode
                      ? 'w3d-segmented-active bg-white/90 dark:bg-slate-800/90 text-slate-900 dark:text-white shadow-sm'
                      : 'w3d-segmented-inactive text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Measurement Units
              </h2>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Choose metric (km, km/h) or imperial (mi, mph) for distance and speed readouts.
              </p>
            </div>
            <div
              className="w3d-segmented-track flex items-center gap-1 p-1 rounded-2xl bg-white/55 dark:bg-slate-900/65 backdrop-blur-xl border border-white/60 dark:border-white/10 self-start sm:self-center"
              role="group"
              aria-label="Measurement units"
            >
              {([
                { id: 'km', label: 'Metric (km)' },
                { id: 'mi', label: 'Imperial (mi)' },
              ] as Array<{ id: DistanceUnit; label: string }>).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onUpdateSettings({ unit: item.id })}
                  aria-pressed={settings.unit === item.id}
                  className={`min-h-[36px] px-3 rounded-xl text-xs font-medium transition-colors whitespace-nowrap ${
                    settings.unit === item.id
                      ? 'w3d-segmented-active bg-white/90 dark:bg-slate-800/90 text-slate-900 dark:text-white shadow-sm'
                      : 'w3d-segmented-inactive text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Notification Sounds
              </h2>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Play subtle chimes for incoming chat messages and friend requests. Bottom navigation dots remain visible when muted.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={!settings.muteNotificationSounds}
              aria-label="Notification sounds"
              data-testid="toggle-notification-sounds-settings"
              onClick={() => onUpdateSettings({ muteNotificationSounds: !settings.muteNotificationSounds })}
              className={`min-h-[40px] px-3.5 py-1.5 rounded-2xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center ${
                !settings.muteNotificationSounds
                  ? 'w3d-btn-primary bg-blue-600 hover:bg-blue-700 text-white'
                  : 'w3d-btn-secondary bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100'
              }`}
            >
              {!settings.muteNotificationSounds ? 'Sounds: ON' : 'Sounds: Muted'}
            </button>
          </div>
        </section>

        {/* Group Ride Voice Announcements */}
        <section
          className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg divide-y divide-white/60 dark:divide-white/10"
          aria-labelledby="group-ride-voice-heading"
        >
          <div className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2
                id="group-ride-voice-heading"
                className="text-sm font-semibold text-slate-900 dark:text-white"
              >
                Group Ride Voice Announcements
              </h2>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Off by default. Enabling allows spoken Group Ride alerts through your device&apos;s active audio output (speaker, wired headset, or Bluetooth). Coordinates are never spoken aloud.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.groupRideVoiceAnnouncementsEnabled}
              aria-label="Group Ride voice announcements"
              data-testid="toggle-group-ride-voice-master"
              onClick={() =>
                onUpdateSettings({
                  groupRideVoiceAnnouncementsEnabled: !settings.groupRideVoiceAnnouncementsEnabled,
                })
              }
              className={`min-h-[40px] px-3.5 py-1.5 rounded-2xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center ${
                settings.groupRideVoiceAnnouncementsEnabled
                  ? 'w3d-btn-primary bg-blue-600 hover:bg-blue-700 text-white'
                  : 'w3d-btn-secondary bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100'
              }`}
            >
              {settings.groupRideVoiceAnnouncementsEnabled ? 'Voice: ON' : 'Voice: OFF'}
            </button>
          </div>

          <div
            className={`px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              !settings.groupRideVoiceAnnouncementsEnabled ? 'opacity-55' : ''
            }`}
          >
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                Alert Announcements
              </h3>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Speak Fuel, Break, Help, and SOS alerts. SOS interrupts lower-priority speech.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.groupRideVoiceAlertAnnouncementsEnabled}
              aria-label="Alert voice announcements"
              disabled={!settings.groupRideVoiceAnnouncementsEnabled}
              data-testid="toggle-group-ride-voice-alerts"
              onClick={() =>
                onUpdateSettings({
                  groupRideVoiceAlertAnnouncementsEnabled:
                    !settings.groupRideVoiceAlertAnnouncementsEnabled,
                })
              }
              className={`min-h-[38px] px-3.5 py-1.5 rounded-2xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center disabled:cursor-not-allowed ${
                settings.groupRideVoiceAlertAnnouncementsEnabled
                  ? 'w3d-btn-primary bg-blue-600 hover:bg-blue-700 text-white'
                  : 'w3d-btn-secondary bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100'
              }`}
            >
              {settings.groupRideVoiceAlertAnnouncementsEnabled ? 'Alerts: ON' : 'Alerts: OFF'}
            </button>
          </div>

          <div
            className={`px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              !settings.groupRideVoiceAnnouncementsEnabled ? 'opacity-55' : ''
            }`}
          >
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                Rider-Status Announcements
              </h3>
              <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Speak ride start announcements, and falling-behind or stopped-rider updates when status detection is enabled. Background speech depends on Android allowing execution.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.groupRideVoiceStatusAnnouncementsEnabled}
              aria-label="Rider-status voice announcements"
              disabled={!settings.groupRideVoiceAnnouncementsEnabled}
              data-testid="toggle-group-ride-voice-status"
              onClick={() =>
                onUpdateSettings({
                  groupRideVoiceStatusAnnouncementsEnabled:
                    !settings.groupRideVoiceStatusAnnouncementsEnabled,
                })
              }
              className={`min-h-[38px] px-3.5 py-1.5 rounded-2xl text-xs font-semibold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center disabled:cursor-not-allowed ${
                settings.groupRideVoiceStatusAnnouncementsEnabled
                  ? 'w3d-btn-primary bg-blue-600 hover:bg-blue-700 text-white'
                  : 'w3d-btn-secondary bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100'
              }`}
            >
              {settings.groupRideVoiceStatusAnnouncementsEnabled ? 'Status: ON' : 'Status: OFF'}
            </button>
          </div>
        </section>

        {/* Local Storage & GPX Management */}
        <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 space-y-4">
          <div className="flex items-center gap-2">
            <HardDrive className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Local IndexedDB Data ({journeyCount} {journeyCount === 1 ? 'journey' : 'journeys'})
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={fileInputRef}
              type="file"
              accept=".gpx,application/gpx+xml,text/xml"
              onChange={(e) => void handleImport(e)}
              className="hidden"
              aria-hidden="true"
              tabIndex={-1}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="w3d-btn-secondary min-h-[40px] px-3.5 py-1.5 rounded-2xl bg-white/60 dark:bg-slate-800/70 backdrop-blur-xl border border-white/60 dark:border-white/10 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-medium flex items-center gap-2 transition-colors"
            >
              <Upload className="w-4 h-4" />
              <span>Import GPX Track</span>
            </button>

            <button
              type="button"
              disabled={journeyCount === 0 || isRecording}
              onClick={() => setConfirmClearOpen(true)}
              className="w3d-btn-danger-soft min-h-[40px] px-3.5 py-1.5 rounded-2xl bg-rose-50/75 dark:bg-rose-950/50 backdrop-blur-xl hover:bg-rose-100 dark:hover:bg-rose-950/80 disabled:opacity-40 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70 text-xs font-medium flex items-center gap-2 transition-colors"
            >
              <Trash2 className="w-4 h-4" />
              <span>Clear All Local Data</span>
            </button>
          </div>
        </section>

        {/* Privacy & Platform Capabilities */}
        <section className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 space-y-4">
          <div className="flex items-center gap-2">
            <Smartphone className="w3d-muted w-4 h-4 text-slate-700 dark:text-slate-300" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {isNativeAndroid
                ? 'Active Native Android & Local Capabilities'
                : 'Web Capabilities & Android Capacitor Readiness'}
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="space-y-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                <ShieldCheck className="w3d-success-icon w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>{isNativeAndroid ? 'Active on This Android Device' : 'Implemented in Web App'}</span>
              </div>
              <ul className="w3d-muted space-y-1 text-slate-600 dark:text-slate-400 list-disc pl-4">
                <li>
                  {isNativeAndroid
                    ? 'Native Fused Location foreground service with locked-screen background tracking'
                    : 'Browser Geolocation API with ~5s target sample interval'}
                </li>
                <li>
                  {isNativeAndroid
                    ? 'Persistent Room + IndexedDB local storage & crash recovery'
                    : 'Persistent IndexedDB storage & crash recovery'}
                </li>
                <li>Offline GPS recording &amp; geospatial calculations</li>
                <li>GPX 1.1 export and import with timestamps</li>
                <li>Timestamp-driven playback &amp; multi-visit inspection</li>
              </ul>
            </div>

            <div className="space-y-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                {isNativeAndroid ? 'Native Android Service Safeguards' : 'Available in Native Android (Capacitor)'}
              </div>
              <ul className="w3d-muted space-y-1 text-slate-600 dark:text-slate-400 list-disc pl-4">
                <li>Persistent Android foreground service notification during active routes</li>
                <li>Automatic session reattachment after backgrounding or reload</li>
                <li>Runtime Fine, Coarse &amp; Notification permission handling</li>
                <li>Orphaned session reconciliation back into Journey History</li>
                <li>Offline route inspection without network dependency</li>
              </ul>
            </div>
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear all local journey data?"
        description={`This will permanently erase all ${journeyCount} saved journeys and their GPS samples from IndexedDB on this browser. Export any journeys you want to keep as GPX first.`}
        confirmLabel="Clear All Data"
        destructive
        onCancel={() => setConfirmClearOpen(false)}
        onConfirm={() => {
          setConfirmClearOpen(false);
          setErrorMsg(null);
          void onClearAllData().then(() => {
            setStatusMsg('All local journey data has been cleared.');
          }).catch((err) => {
            setErrorMsg(err instanceof Error ? err.message : 'Could not clear local journey data.');
          });
        }}
      />
    </div>
  );
};
