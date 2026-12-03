import React from 'react';
import {
  Clock,
  MessageCircle,
  MapPin,
  Moon,
  Navigation,
  Sun,
  UserRound,
  UsersRound,
} from 'lucide-react';
import type { AppAppearance, ThemeMode } from '../types/settings';

export type AppRoute =
  | 'live'
  | 'history'
  | 'details'
  | 'conversation'
  | 'chat'
  | 'friends'
  | 'profile';

type MainRoute = 'live' | 'history' | 'chat' | 'friends' | 'profile';

interface NavShellProps {
  activeRoute: AppRoute;
  isRecording: boolean;
  journeyCount: number;
  hasUnreadChat?: boolean;
  hasPendingFriendRequests?: boolean;
  pendingLocationRequestCount?: number;
  hasActiveLocationSharing?: boolean;
  theme: ThemeMode;
  appearance: AppAppearance;
  onNavigate: (route: MainRoute) => void;
  onToggleTheme: () => void;
  children: React.ReactNode;
}

const mobileNavItems: Array<{
  id: string;
  route: MainRoute;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'live', route: 'live', label: 'Live', icon: Navigation },
  { id: 'history', route: 'history', label: 'History', icon: Clock },
  { id: 'chat', route: 'chat', label: 'Chat', icon: MessageCircle },
  { id: 'friends', route: 'friends', label: 'Friends', icon: UsersRound },
  { id: 'profile', route: 'profile', label: 'Profile', icon: UserRound },
];

export const NavShell: React.FC<NavShellProps> = ({
  activeRoute,
  isRecording,
  journeyCount,
  hasUnreadChat = false,
  hasPendingFriendRequests = false,
  pendingLocationRequestCount = 0,
  hasActiveLocationSharing = false,
  theme,
  appearance,
  onNavigate,
  onToggleTheme,
  children,
}) => {
  const selectedRoute = activeRoute === 'details'
    ? 'history'
    : activeRoute === 'conversation'
      ? 'chat'
      : activeRoute;
  const mobileSelectedIndex = mobileNavItems.findIndex(({ route }) => route === selectedRoute);
  const appearanceEnabled = activeRoute !== 'live' && activeRoute !== 'details';
  const activePalette = appearance[theme];
  const backgroundColors = theme === 'dark'
    ? { porcelain: '#55534e', oat: '#514a40', sage: '#35443d', stone: '#77746e', charcoal: '#343638' }
    : { porcelain: '#e9e7e1', oat: '#d8d2c8', sage: '#b8c2b3', stone: '#77746e', charcoal: '#343638' };
  const foregroundColors = theme === 'dark'
    ? { ivory: '#55534e', mist: '#4b4d4b', taupe: '#625b51', slate: '#777c78', graphite: '#44484a' }
    : { ivory: '#f8f6f0', mist: '#e8e5de', taupe: '#c9c1b5', slate: '#777c78', graphite: '#44484a' };
  const appearanceStyle = {
    '--wa-bg': backgroundColors[activePalette.background],
    '--wa-accent': '#718b89',
    '--wa-surface': foregroundColors[activePalette.foreground],
    '--wa-text': theme === 'dark' ? '#f1eee8' : ({ porcelain: '#4b4a46', oat: '#49443d', sage: '#35443d', stone: '#f5f2ea', charcoal: '#f1eee8' } as const)[activePalette.background],
    '--wa-muted': theme === 'dark' ? '#c6c3bc' : ({ porcelain: '#77756f', oat: '#71695e', sage: '#53655a', stone: '#e0ddd4', charcoal: '#c6c3bc' } as const)[activePalette.background],
  } as React.CSSProperties;
  const navButtonClass = (route: MainRoute, isSelected = selectedRoute === route) =>
    `relative min-h-[40px] px-1 text-xs lg:text-sm font-medium transition-colors whitespace-nowrap shrink-0 flex items-center gap-2 ${
      isSelected
        ? 'text-blue-600 dark:text-blue-400'
        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
    }`;

  return (
    <div className={`h-dvh w-full flex flex-col bg-slate-200 dark:bg-slate-950 text-slate-900 dark:text-slate-100 overflow-hidden ${appearanceEnabled ? 'wayline-appearance-shell' : ''}`} style={appearanceEnabled ? appearanceStyle : undefined} data-wa-material={appearanceEnabled ? appearance.material : undefined} data-wa-shape={appearanceEnabled ? appearance.shape : undefined} data-wa-bg={appearanceEnabled ? activePalette.background : undefined} data-wa-fg={appearanceEnabled ? activePalette.foreground : undefined}>
      {/* Desktop Top Bar */}
      <header className="hidden md:flex items-center justify-between gap-3 lg:gap-8 h-14 px-4 lg:px-6 bg-white/75 dark:bg-slate-900/95 backdrop-blur-xl border-b border-white/80 dark:border-slate-800 shadow-[0_4px_18px_rgba(15,23,42,0.04)] shrink-0 z-30">
        <a
          href="#live"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('live');
          }}
          className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0"
        >
          Wayline
        </a>

        <nav aria-label="Primary navigation" className="flex flex-1 justify-center items-center gap-2 lg:gap-7 min-w-0">
          <button type="button" onClick={() => onNavigate('live')} className={navButtonClass('live')}>
            <span>Live Track</span>
            {isRecording && (
              <span className="w-2 h-2 rounded-full bg-emerald-500" title="Recording active" aria-label="Recording active" />
            )}
            {selectedRoute === 'live' && <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600 dark:bg-blue-400 rounded-full" />}
          </button>
          <button type="button" onClick={() => onNavigate('history')} className={navButtonClass('history')}>
            <span>History ({journeyCount})</span>
            {selectedRoute === 'history' && <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600 dark:bg-blue-400 rounded-full" />}
          </button>
          <button type="button" onClick={() => onNavigate('chat')} className={navButtonClass('chat')}>
            <span className="relative inline-flex items-center">
              Chat
              {(hasActiveLocationSharing || pendingLocationRequestCount > 0) && (
                <span className="absolute -top-2.5 -right-3.5 flex items-center gap-0.5 z-20 pointer-events-none" data-testid="nav-chat-location-indicators">
                  {hasActiveLocationSharing && (
                    <span className="w-[17px] h-[17px] rounded-full bg-emerald-600 text-white border-2 border-white dark:border-slate-900 shadow-md inline-flex items-center justify-center" title="Live location sharing active" aria-label="Live location sharing active" data-testid="nav-chat-active-sharing">
                      <MapPin className="w-2.5 h-2.5" />
                    </span>
                  )}
                  {pendingLocationRequestCount > 0 && (
                    <span className="min-w-[19px] h-[19px] px-1 rounded-full bg-rose-600 text-white border-2 border-white dark:border-slate-900 shadow-md inline-flex items-center justify-center gap-0.5 translate-x-1" title="Pending location requests" aria-label={`${pendingLocationRequestCount} pending location requests`} data-testid="nav-chat-location-badge">
                      <MapPin className="w-3 h-3" />
                      <span className="text-[9px] font-bold leading-none">{pendingLocationRequestCount > 99 ? '99+' : pendingLocationRequestCount}</span>
                    </span>
                  )}
                </span>
              )}
            </span>
            {!hasActiveLocationSharing && pendingLocationRequestCount === 0 && hasUnreadChat ? (
              <span className="w-2 h-2 rounded-full bg-emerald-500" title="Unread messages" aria-label="Unread messages" />
            ) : null}
            {selectedRoute === 'chat' && <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600 dark:bg-blue-400 rounded-full" />}
          </button>
          <button type="button" onClick={() => onNavigate('friends')} className={navButtonClass('friends')}>
            <span>Connect Friends</span>
            {hasPendingFriendRequests && (
              <span className="w-2 h-2 rounded-full bg-blue-600 dark:bg-blue-400" title="Pending friend requests" aria-label="Pending friend requests" />
            )}
            {selectedRoute === 'friends' && <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600 dark:bg-blue-400 rounded-full" />}
          </button>
          <button type="button" onClick={() => onNavigate('profile')} className={navButtonClass('profile')}>
            <span>My Profile</span>
            {selectedRoute === 'profile' && <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-600 dark:bg-blue-400 rounded-full" />}
          </button>
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light map theme' : 'Switch to dark map theme'}
            className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors flex items-center gap-2 whitespace-nowrap shrink-0"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            <span>{theme === 'dark' ? 'Light Map' : 'Dark Map'}</span>
          </button>
        </div>
      </header>

      <main className="flex-1 min-h-0 relative overflow-hidden pb-0">
        {appearanceEnabled ? <div className="wayline-appearance-content h-full min-h-0 overflow-hidden">{children}</div> : children}
        {/* Fixed glass fade: scrolling content moves underneath and blends through it. */}
        <div
          aria-hidden="true"
          className="md:hidden pointer-events-none absolute top-0 left-0 right-0 z-40 h-[10mm] min-h-[10mm] bg-[linear-gradient(to_bottom,rgba(51,65,85,0.35)_0%,rgba(51,65,85,0.35)_50%,transparent_100%)] dark:bg-[linear-gradient(to_bottom,rgba(30,41,59,0.45)_0%,rgba(30,41,59,0.45)_50%,transparent_100%)] backdrop-blur-xl shadow-[0_3px_14px_rgba(15,23,42,0.08)]"
        />
      </main>

      {/* Floating glass navigation pill; safe-area spacing keeps it above Android system navigation. */}
      <nav
        aria-label="Mobile navigation"
        className={`md:hidden fixed bottom-[calc(env(safe-area-inset-bottom,0px)+12px)] left-1/2 -translate-x-1/2 z-40 isolate h-[66px] w-[calc(100%-28px)] max-w-[390px] rounded-full border border-white/70 dark:border-white/10 bg-white/62 dark:bg-slate-900/62 backdrop-blur-2xl shadow-[0_10px_34px_rgba(15,23,42,0.18),inset_0_1px_0_rgba(255,255,255,0.5)] grid grid-cols-5 items-center px-1.5 ${appearanceEnabled ? "wayline-appearance-nav" : ""}`}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-1.5 top-1.5 z-0 h-[54px] w-[calc((100%_-_12px)_/_5)] rounded-full border border-slate-300/80 dark:border-white/10 bg-gradient-to-br from-slate-200/95 to-blue-100/90 dark:from-white/16 dark:to-blue-400/10 backdrop-blur-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.8),0_3px_12px_rgba(59,130,246,0.16)] transition-transform duration-[460ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform"
          style={{ transform: `translateX(${Math.max(0, mobileSelectedIndex) * 100}%)` }}
        />
        {mobileNavItems.map(({ id, route, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => onNavigate(route)}
            aria-label={id === 'history' ? `History, ${journeyCount} journeys` : id === 'live' ? 'Live Track' : id === 'friends' ? 'Connect Friends' : id === 'profile' ? 'My Profile' : 'Chat'}
            aria-current={selectedRoute === route ? 'page' : undefined}
            className={`relative z-10 h-[54px] min-h-[44px] min-w-0 mx-0.5 rounded-full flex flex-col items-center justify-center gap-0.5 transition-colors duration-300 ${
              selectedRoute === route
                ? 'text-blue-700 dark:text-blue-200'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <span className="relative flex items-center justify-center h-5">
              <Icon className="w-[18px] h-[18px]" />
              {route === 'live' && isRecording && (
                <span className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-emerald-500" aria-label="Recording active" />
              )}
              {route === 'chat' && (hasActiveLocationSharing || pendingLocationRequestCount > 0) && (
                <span className="absolute -top-2 -right-3 flex items-center gap-0.5 z-20 pointer-events-none" data-testid="nav-chat-location-indicators">
                  {hasActiveLocationSharing && (
                    <span className="w-[17px] h-[17px] rounded-full bg-emerald-600 text-white border-2 border-white dark:border-slate-900 shadow-md inline-flex items-center justify-center" title="Live location sharing active" aria-label="Live location sharing active" data-testid="nav-chat-active-sharing">
                      <MapPin className="w-2.5 h-2.5" />
                    </span>
                  )}
                  {pendingLocationRequestCount > 0 && (
                    <span className="min-w-[19px] h-[19px] px-1 rounded-full bg-rose-600 text-white border-2 border-white dark:border-slate-900 shadow-md inline-flex items-center justify-center gap-0.5 translate-x-[15px]" title="Pending location requests" aria-label={`${pendingLocationRequestCount} pending location requests`} data-testid="nav-chat-location-badge">
                      <MapPin className="w-3 h-3" />
                      <span className="text-[9px] font-bold leading-none">{pendingLocationRequestCount > 99 ? '99+' : pendingLocationRequestCount}</span>
                    </span>
                  )}
                </span>
              )}
              {route === 'chat' && !hasActiveLocationSharing && pendingLocationRequestCount === 0 && hasUnreadChat ? (
                <span className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-emerald-500" title="Unread messages" aria-label="Unread messages" data-testid="nav-chat-unread-dot" />
              ) : null}
              {route === 'friends' && hasPendingFriendRequests && (
                <span
                  className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-blue-600 dark:bg-blue-400"
                  title="Pending friend requests"
                  aria-label="Pending friend requests"
                  data-testid="nav-friends-pending-dot"
                />
              )}
            </span>
            <span className="max-w-full truncate px-0.5 text-[9px] min-[360px]:text-[10px] font-medium tracking-tight">
              {label}
            </span>
          </button>
        ))}
      </nav>
    </div>
  );
};
