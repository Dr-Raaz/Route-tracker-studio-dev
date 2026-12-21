import React from 'react';
import {
  AlertOctagon,
  Check,
  CheckCircle2,
  ChevronDown,
  Coffee,
  Fuel,
  HelpCircle,
  MapPin,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  canAcknowledgeGroupRideAlert,
  canResolveGroupRideSos,
  formatAlertClockTime,
  formatAlertTimestampLabel,
  GROUP_RIDE_ALERT_META,
  selectIncomingAlertBanners,
} from './groupRideAlertLogic';
import type {
  GroupRideAlertItem,
  GroupRideAlertKind,
  GroupRideSession,
} from './groupRideTypes';

function AlertKindIcon({
  kind,
  className = 'w-4 h-4',
}: {
  kind: GroupRideAlertKind;
  className?: string;
}) {
  switch (kind) {
    case 'fuel':
      return <Fuel className={className} />;
    case 'break':
      return <Coffee className={className} />;
    case 'help':
      return <HelpCircle className={className} />;
    case 'sos':
      return <AlertOctagon className={className} />;
  }
}

function getAlertToneClasses(kind: GroupRideAlertKind, isResolvedOrCancelled: boolean): {
  card: string;
  iconBg: string;
  badge: string;
} {
  if (isResolvedOrCancelled) {
    return {
      card: 'border-slate-200/80 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-900/80 text-slate-700 dark:text-slate-300',
      iconBg: 'bg-slate-400 text-white',
      badge: 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300',
    };
  }
  switch (kind) {
    case 'sos':
      return {
        card: 'border-rose-500 bg-rose-600 text-white shadow-xl ring-2 ring-rose-300/70 dark:ring-rose-500/50',
        iconBg: 'bg-white text-rose-700',
        badge: 'bg-white/20 text-white',
      };
    case 'help':
      return {
        card: 'border-amber-400 dark:border-amber-500 bg-amber-50/95 dark:bg-amber-950/95 text-amber-950 dark:text-amber-50 shadow-lg',
        iconBg: 'bg-amber-500 text-white',
        badge: 'bg-amber-200/80 dark:bg-amber-900/80 text-amber-900 dark:text-amber-100',
      };
    case 'break':
      return {
        card: 'border-teal-300/90 dark:border-teal-700/80 bg-teal-50/95 dark:bg-teal-950/90 text-teal-950 dark:text-teal-50 shadow-md',
        iconBg: 'bg-teal-600 text-white',
        badge: 'bg-teal-200/70 dark:bg-teal-900/70 text-teal-900 dark:text-teal-100',
      };
    case 'fuel':
    default:
      return {
        card: 'border-sky-300/90 dark:border-sky-700/80 bg-sky-50/95 dark:bg-sky-950/90 text-sky-950 dark:text-sky-50 shadow-md',
        iconBg: 'bg-sky-600 text-white',
        badge: 'bg-sky-200/70 dark:bg-sky-900/70 text-sky-900 dark:text-sky-100',
      };
  }
}

export interface GroupRideAlertBannerStackProps {
  ride: GroupRideSession;
  currentUserId: string;
  alerts: readonly GroupRideAlertItem[];
  dismissedAlertIds: ReadonlySet<string>;
  focusedAlertId: string | null;
  nowMs: number;
  acknowledgingIds: ReadonlySet<string>;
  resolvingIds: ReadonlySet<string>;
  onAcknowledge: (alertId: string) => void;
  onRequestResolveSos: (alert: GroupRideAlertItem) => void;
  onDismissBanner: (alertId: string) => void;
  onLocateAlert: (alert: GroupRideAlertItem) => void;
  onOpenHistory: () => void;
}

export const GroupRideAlertBannerStack: React.FC<GroupRideAlertBannerStackProps> = ({
  ride,
  currentUserId,
  alerts,
  dismissedAlertIds,
  focusedAlertId,
  nowMs,
  acknowledgingIds,
  resolvingIds,
  onAcknowledge,
  onRequestResolveSos,
  onDismissBanner,
  onLocateAlert,
  onOpenHistory,
}) => {
  const banners = selectIncomingAlertBanners(alerts, currentUserId, dismissedAlertIds, focusedAlertId);
  if (banners.length === 0) return null;

  const visible = banners.slice(0, 2);
  const overflowCount = banners.length - visible.length;

  return (
    <div
      className="pointer-events-auto max-w-md space-y-2"
      role="region"
      aria-label="Incoming Group Ride alerts"
      data-testid="group-ride-alert-banner-stack"
    >
      {visible.map((alert) => {
        const meta = GROUP_RIDE_ALERT_META[alert.kind];
        const isSos = alert.kind === 'sos';
        const isSelf = alert.senderUserId === currentUserId;
        const tone = getAlertToneClasses(alert.kind, alert.status !== 'active');
        const canAck = canAcknowledgeGroupRideAlert(alert, currentUserId, ride.status);
        const canResolve = canResolveGroupRideSos(alert, currentUserId, ride);
        const isAcking = acknowledgingIds.has(alert.id);
        const isResolving = resolvingIds.has(alert.id);

        return (
          <div
            key={alert.id}
            role={isSos || alert.kind === 'help' ? 'alert' : 'status'}
            aria-live={isSos ? 'assertive' : 'polite'}
            className={`rounded-2xl border backdrop-blur-xl p-3 text-xs space-y-2 ${tone.card}`}
            data-testid={`group-ride-alert-banner-${alert.id}`}
            data-alert-kind={alert.kind}
          >
            <div className="flex items-start gap-2.5">
              <div
                className={`w-8 h-8 rounded-xl shrink-0 flex items-center justify-center ${tone.iconBg} ${
                  isSos ? 'animate-pulse' : ''
                }`}
              >
                <AlertKindIcon kind={alert.kind} className="w-4 h-4" />
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold tracking-tight">
                    {isSos ? 'SOS EMERGENCY' : meta.headline}
                  </span>
                  <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${tone.badge}`}>
                    {formatAlertTimestampLabel(alert, nowMs)}
                  </span>
                  {alert.acknowledgementCount > 0 && (
                    <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${tone.badge}`}>
                      {alert.acknowledgementCount} ack
                    </span>
                  )}
                </div>
                <p className={`mt-0.5 leading-snug ${isSos ? 'text-white/95' : 'opacity-90'}`}>
                  {isSelf
                    ? 'Active emergency alert sent to ride participants.'
                    : meta.incomingSummary(alert.senderDisplayName)}
                </p>
              </div>

              <button
                type="button"
                onClick={() => onDismissBanner(alert.id)}
                aria-label="Hide alert banner (does not acknowledge or resolve)"
                title="Hide banner only"
                className={`w-7 h-7 rounded-lg shrink-0 flex items-center justify-center transition-colors ${
                  isSos
                    ? 'hover:bg-white/20 text-white'
                    : 'hover:bg-black/10 dark:hover:bg-white/10 opacity-75 hover:opacity-100'
                }`}
                data-testid={`group-ride-alert-dismiss-${alert.id}`}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              {canAck && (
                <button
                  type="button"
                  disabled={isAcking}
                  onClick={() => onAcknowledge(alert.id)}
                  className={`min-h-[32px] px-2.5 py-1 rounded-xl text-[11px] font-semibold inline-flex items-center gap-1 transition-colors disabled:opacity-60 ${
                    isSos
                      ? 'bg-white text-rose-700 hover:bg-rose-50'
                      : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 hover:opacity-90'
                  }`}
                  data-testid={`group-ride-alert-ack-btn-${alert.id}`}
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{isAcking ? 'Sending...' : 'Acknowledge'}</span>
                </button>
              )}

              {alert.acknowledgedByMe && (
                <span
                  className={`min-h-[32px] px-2.5 py-1 rounded-xl text-[11px] font-semibold inline-flex items-center gap-1 ${tone.badge}`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Acknowledged</span>
                </span>
              )}

              {alert.location && (
                <button
                  type="button"
                  onClick={() => onLocateAlert(alert)}
                  className={`min-h-[32px] px-2.5 py-1 rounded-xl text-[11px] font-semibold inline-flex items-center gap-1 transition-colors ${
                    isSos
                      ? 'bg-white/20 hover:bg-white/30 text-white'
                      : 'bg-black/10 dark:bg-white/10 hover:bg-black/15 dark:hover:bg-white/15'
                  }`}
                  data-testid={`group-ride-alert-locate-btn-${alert.id}`}
                >
                  <MapPin className="w-3.5 h-3.5" />
                  <span>Locate</span>
                </button>
              )}

              {canResolve && (
                <button
                  type="button"
                  disabled={isResolving}
                  onClick={() => onRequestResolveSos(alert)}
                  className="min-h-[32px] px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-700 text-white inline-flex items-center gap-1 transition-colors disabled:opacity-60"
                  data-testid={`group-ride-alert-resolve-btn-${alert.id}`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{isResolving ? 'Resolving...' : 'Resolve SOS'}</span>
                </button>
              )}
            </div>
          </div>
        );
      })}

      {overflowCount > 0 && (
        <button
          type="button"
          onClick={onOpenHistory}
          className="px-3 py-1.5 rounded-xl bg-slate-900/90 text-white text-[11px] font-semibold shadow-md"
          data-testid="group-ride-alert-more-btn"
        >
          +{overflowCount} more active {overflowCount === 1 ? 'alert' : 'alerts'} · View all
        </button>
      )}
    </div>
  );
};

export interface GroupRideAlertsHistoryPanelProps {
  ride: GroupRideSession;
  currentUserId: string;
  alerts: readonly GroupRideAlertItem[];
  nowMs: number;
  isLoading: boolean;
  syncError: string | null;
  acknowledgingIds: ReadonlySet<string>;
  resolvingIds: ReadonlySet<string>;
  onClose: () => void;
  onRefresh: () => void;
  onAcknowledge: (alertId: string) => void;
  onRequestResolveSos: (alert: GroupRideAlertItem) => void;
  onLocateAlert: (alert: GroupRideAlertItem) => void;
}

export const GroupRideAlertsHistoryPanel: React.FC<GroupRideAlertsHistoryPanelProps> = ({
  ride,
  currentUserId,
  alerts,
  nowMs,
  isLoading,
  syncError,
  acknowledgingIds,
  resolvingIds,
  onClose,
  onRefresh,
  onAcknowledge,
  onRequestResolveSos,
  onLocateAlert,
}) => {
  const activeCount = alerts.filter((item) => item.status === 'active').length;

  return (
    <aside
      aria-label="Group Ride alerts history"
      className="w3d-card absolute inset-x-3 bottom-3 z-20 md:left-auto md:right-3 md:w-96 max-h-[68%] rounded-3xl border border-white/80 dark:border-white/10 bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl shadow-2xl flex flex-col overflow-hidden"
      data-testid="group-ride-alerts-panel"
    >
      <div className="px-4 py-3 border-b border-slate-200/70 dark:border-slate-800 w3d-divider-bottom flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-slate-900 dark:text-white">
            Alerts ({alerts.length})
          </h2>
          <p className="w3d-muted text-[11px] text-slate-500 dark:text-slate-400">
            {activeCount} active · Acknowledging marks seen; only SOS can be resolved
          </p>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh alerts"
            className="w-9 h-9 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            data-testid="group-ride-alerts-refresh-btn"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close alerts panel"
            className="w3d-btn-secondary w-9 h-9 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <ChevronDown className="w-5 h-5" />
          </button>
        </div>
      </div>

      <div className="p-3 overflow-y-auto space-y-2.5">
        {syncError && (
          <div
            role="alert"
            className="rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/60 p-2.5 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-2"
          >
            <span className="min-w-0 flex-1">{syncError}</span>
            <button
              type="button"
              onClick={onRefresh}
              className="shrink-0 min-h-[28px] px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-semibold"
            >
              Retry
            </button>
          </div>
        )}

        {isLoading && alerts.length === 0 ? (
          <p className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
            Loading ride alerts...
          </p>
        ) : alerts.length === 0 ? (
          <p className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
            No Fuel, Break, Help, or SOS alerts have been sent during this ride yet.
          </p>
        ) : (
          alerts.map((alert) => {
            const meta = GROUP_RIDE_ALERT_META[alert.kind];
            const isActive = alert.status === 'active';
            const isSos = alert.kind === 'sos';
            const tone = getAlertToneClasses(alert.kind, !isActive);
            const canAck = canAcknowledgeGroupRideAlert(alert, currentUserId, ride.status);
            const canResolve = canResolveGroupRideSos(alert, currentUserId, ride);
            const isAcking = acknowledgingIds.has(alert.id);
            const isResolving = resolvingIds.has(alert.id);
            const clockTime = formatAlertClockTime(alert.createdAtIso);

            return (
              <div
                key={alert.id}
                className={`rounded-2xl border p-3 text-xs space-y-2 ${tone.card}`}
                data-testid={`group-ride-alert-history-row-${alert.id}`}
              >
                <div className="flex items-start gap-2.5">
                  <div className={`w-8 h-8 rounded-xl shrink-0 flex items-center justify-center ${tone.iconBg}`}>
                    <AlertKindIcon kind={alert.kind} className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold truncate">{meta.headline}</span>
                      <span className={`shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-semibold uppercase ${tone.badge}`}>
                        {alert.status}
                      </span>
                    </div>
                    <p className={`mt-0.5 text-[11px] ${isSos && isActive ? 'text-white/90' : 'opacity-80'}`}>
                      {alert.senderDisplayName}
                      {alert.senderUserId === currentUserId ? ' (You)' : ''} ·{' '}
                      {alert.senderRole === 'leader' ? 'Leader' : alert.senderRole === 'sweep' ? 'Sweep' : 'Rider'} ·{' '}
                      {formatAlertTimestampLabel(alert, nowMs)}
                      {clockTime ? ` (${clockTime})` : ''}
                    </p>
                  </div>
                </div>

                <div className={`text-[11px] space-y-1 ${isSos && isActive ? 'text-white/90' : 'opacity-85'}`}>
                  <p>
                    Location:{' '}
                    {alert.location
                      ? `${alert.location.latitude.toFixed(5)}, ${alert.location.longitude.toFixed(5)}${
                          alert.location.accuracyMeters !== null
                            ? ` (±${Math.round(alert.location.accuracyMeters)}m)`
                            : ''
                        }`
                      : 'Unavailable when sent'}
                  </p>
                  <p>
                    Acknowledgements:{' '}
                    {alert.acknowledgements.length > 0
                      ? alert.acknowledgements.map((ack) => ack.displayName).join(', ')
                      : 'None yet'}
                  </p>
                  {alert.status === 'resolved' && alert.resolvedAtIso && (
                    <p className="font-semibold text-emerald-700 dark:text-emerald-400">
                      Resolved by {alert.resolvedByDisplayName ?? 'authorized rider'} at{' '}
                      {formatAlertClockTime(alert.resolvedAtIso)}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {alert.location && (
                    <button
                      type="button"
                      onClick={() => onLocateAlert(alert)}
                      className={`min-h-[30px] px-2.5 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 ${
                        isSos && isActive
                          ? 'bg-white/20 hover:bg-white/30 text-white'
                          : 'bg-black/10 dark:bg-white/10 hover:bg-black/15 dark:hover:bg-white/15'
                      }`}
                    >
                      <MapPin className="w-3 h-3" />
                      <span>Locate</span>
                    </button>
                  )}

                  {canAck && (
                    <button
                      type="button"
                      disabled={isAcking}
                      onClick={() => onAcknowledge(alert.id)}
                      className={`min-h-[30px] px-2.5 py-1 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-60 ${
                        isSos && isActive
                          ? 'bg-white text-rose-700 hover:bg-rose-50'
                          : 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                      }`}
                    >
                      <Check className="w-3 h-3" />
                      <span>{isAcking ? 'Sending...' : 'Acknowledge'}</span>
                    </button>
                  )}

                  {canResolve && (
                    <button
                      type="button"
                      disabled={isResolving}
                      onClick={() => onRequestResolveSos(alert)}
                      className="min-h-[30px] px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-700 text-white inline-flex items-center gap-1 disabled:opacity-60"
                    >
                      <CheckCircle2 className="w-3 h-3" />
                      <span>{isResolving ? 'Resolving...' : 'Resolve SOS'}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
