import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Crosshair, Loader2, MapPin, WifiOff } from 'lucide-react';
import {
  Map as MapLibreMap,
  Marker,
  setWorkerUrl,
  type LngLatBoundsLike,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { ThemeMode } from '../../types/settings';
import type { LiveLocation, LocationShareSession } from '../../services/locationSharing/locationSharingService';

setWorkerUrl(maplibreWorkerUrl);

interface SharedLocationMapProps {
  theme: ThemeMode;
  currentUserId: string;
  session: LocationShareSession;
  locations: readonly LiveLocation[];
  isLoading: boolean;
  isPublishing: boolean;
  error: string | null;
  isEnding?: boolean;
  onEndLocationShare?: (sessionId: string) => Promise<unknown>;
  onBack: () => void;
}

function ageLabel(timestamp: string): string {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return 'Time unavailable';
  const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (seconds < 10) return 'Updated just now';
  if (seconds < 60) return `Updated ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${minutes}m ago`;
  return `Updated ${Math.floor(minutes / 60)}h ago`;
}

export function SharedLocationMap({
  theme,
  currentUserId,
  session,
  locations,
  isLoading,
  isPublishing,
  error,
  isEnding = false,
  onEndLocationShare,
  onBack,
}: SharedLocationMapProps) {
  const mapElementRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Map<string, Marker>>(new Map());
  const hasInitialFitRef = useRef(false);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);

  useEffect(() => {
    if (!mapElementRef.current) return;
    const map = new MapLibreMap({
      container: mapElementRef.current,
      center: [0, 20],
      zoom: 2,
      attributionControl: { compact: true },
      style: {
        version: 8,
        sources: {
          osm: {
            type: 'raster',
            tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
            tileSize: 256,
            attribution: '© OpenStreetMap contributors',
          },
        },
        layers: [{
          id: 'osm-base',
          type: 'raster',
          source: 'osm',
          paint: theme === 'dark'
            ? { 'raster-brightness-min': 0.02, 'raster-brightness-max': 0.34, 'raster-contrast': 0.35, 'raster-saturation': -0.65 }
            : { 'raster-brightness-min': 0, 'raster-brightness-max': 1, 'raster-contrast': 0, 'raster-saturation': 0 },
        }],
      },
    });
    mapRef.current = map;
    map.on('error', (event) => {
      if ((event as { sourceId?: string }).sourceId === 'osm') setTilesUnavailable(true);
    });
    map.on('sourcedata', (event) => {
      if (event.sourceId === 'osm' && event.isSourceLoaded) setTilesUnavailable(false);
    });
    return () => {
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const applyTheme = () => {
      if (!map.getLayer('osm-base')) return;
      map.setPaintProperty('osm-base', 'raster-brightness-min', theme === 'dark' ? 0.02 : 0);
      map.setPaintProperty('osm-base', 'raster-brightness-max', theme === 'dark' ? 0.34 : 1);
      map.setPaintProperty('osm-base', 'raster-contrast', theme === 'dark' ? 0.35 : 0);
      map.setPaintProperty('osm-base', 'raster-saturation', theme === 'dark' ? -0.65 : 0);
    };
    if (map.isStyleLoaded()) applyTheme();
    else map.once('load', applyTheme);
  }, [theme]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const visibleIds = new Set(locations.map((location) => location.userId));
    markersRef.current.forEach((marker, userId) => {
      if (!visibleIds.has(userId)) {
        marker.remove();
        markersRef.current.delete(userId);
      }
    });

    locations.forEach((location) => {
      const own = location.userId === currentUserId;
      let marker = markersRef.current.get(location.userId);
      if (!marker) {
        const element = document.createElement('div');
        element.className = 'flex flex-col items-center gap-1 pointer-events-none';
        const pin = document.createElement('div');
        pin.className = `w-5 h-5 rounded-full border-[3px] border-white shadow-lg ${own ? 'bg-blue-600' : 'bg-emerald-500'}`;
        const label = document.createElement('span');
        label.className = 'px-2 py-1 rounded-lg text-[11px] font-semibold text-white bg-slate-950/85 whitespace-nowrap shadow-md';
        label.textContent = own ? 'You' : session.peerDisplayName || `@${session.peerUsername}`;
        element.append(pin, label);
        marker = new Marker({ element, anchor: 'bottom' }).setLngLat([location.longitude, location.latitude]).addTo(map);
        markersRef.current.set(location.userId, marker);
      } else {
        marker.setLngLat([location.longitude, location.latitude]);
      }
    });

    if (!hasInitialFitRef.current && locations.length > 0) {
      hasInitialFitRef.current = true;
      if (locations.length === 1) {
        map.easeTo({ center: [locations[0].longitude, locations[0].latitude], zoom: 15, duration: 450 });
      } else {
        const bounds: LngLatBoundsLike = [
          [Math.min(...locations.map((item) => item.longitude)), Math.min(...locations.map((item) => item.latitude))],
          [Math.max(...locations.map((item) => item.longitude)), Math.max(...locations.map((item) => item.latitude))],
        ];
        map.fitBounds(bounds, { padding: 90, maxZoom: 15, duration: 500 });
      }
    }
  }, [currentUserId, locations, session.peerDisplayName, session.peerUsername]);

  const fitAll = () => {
    const map = mapRef.current;
    if (!map || locations.length === 0) return;
    if (locations.length === 1) {
      map.easeTo({ center: [locations[0].longitude, locations[0].latitude], zoom: 15, duration: 400 });
      return;
    }
    map.fitBounds([
      [Math.min(...locations.map((item) => item.longitude)), Math.min(...locations.map((item) => item.latitude))],
      [Math.max(...locations.map((item) => item.longitude)), Math.max(...locations.map((item) => item.latitude))],
    ], { padding: 90, maxZoom: 15, duration: 450 });
  };

  const ownLocation = locations.find((item) => item.userId === currentUserId);
  const peerLocation = locations.find((item) => item.userId !== currentUserId);
  const peerName = session.peerDisplayName || `@${session.peerUsername}`;

  return (
    <section className="fixed inset-0 z-[120] bg-slate-100 dark:bg-slate-950 flex flex-col" data-testid="shared-location-map">
      <header className="relative z-20 shrink-0 px-3 py-3 bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border-b border-slate-200 dark:border-white/10 flex items-center gap-3">
        <button type="button" onClick={onBack} aria-label="Back to conversation" className="w-10 h-10 rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-white/10">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Shared live map</h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">You and {peerName}</p>
        </div>
        <button
          type="button"
          disabled={isEnding || !onEndLocationShare}
          onClick={async () => {
            if (!onEndLocationShare || isEnding) return;
            if (!window.confirm('End live location sharing for both you and this friend?')) return;
            const result = await onEndLocationShare(session.sessionId);
            if (result) onBack();
          }}
          className="shrink-0 min-h-[40px] px-3 rounded-xl bg-gradient-to-br from-rose-100/90 via-rose-200/65 to-white/35 dark:from-rose-500/30 dark:via-rose-600/20 dark:to-white/5 backdrop-blur-2xl border border-rose-300/75 dark:border-rose-300/30 shadow-[0_8px_24px_rgba(225,29,72,0.18),inset_0_1px_0_rgba(255,255,255,0.8)] text-rose-800 dark:text-rose-100 hover:from-rose-200/95 hover:via-rose-300/70 active:scale-[0.97] disabled:opacity-60 disabled:cursor-not-allowed transition-all inline-flex items-center justify-center gap-1.5"
          aria-label="End location sharing"
          data-testid="end-location-sharing-btn"
        >
          {isEnding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <MapPin className="w-3.5 h-3.5" />}
          <span className="text-[11px] font-semibold whitespace-nowrap">{isEnding ? 'Ending…' : 'End sharing'}</span>
        </button>
      </header>

      <div className="relative flex-1 min-h-0">
        <div ref={mapElementRef} className="absolute inset-0" />
        {tilesUnavailable && (
          <div className="absolute top-3 left-3 right-3 z-10 p-2.5 rounded-xl bg-amber-50/95 dark:bg-amber-950/90 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-100 flex items-center gap-2">
            <WifiOff className="w-4 h-4 shrink-0" /> Map tiles unavailable. Location updates may still work.
          </div>
        )}
        <button type="button" onClick={fitAll} className="absolute right-3 top-3 z-10 w-11 h-11 rounded-xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-slate-700 shadow-md flex items-center justify-center" aria-label="Fit all shared locations">
          <Crosshair className="w-5 h-5 text-blue-600 dark:text-blue-400" />
        </button>
        {locations.length === 0 && (
          <div className="absolute inset-x-5 top-1/2 -translate-y-1/2 z-10 mx-auto max-w-xs p-4 rounded-2xl bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-white/10 shadow-xl text-center">
            {isLoading ? <Loader2 className="w-6 h-6 animate-spin mx-auto text-blue-600" /> : <MapPin className="w-6 h-6 mx-auto text-slate-400" />}
            <p className="mt-2 text-sm font-semibold text-slate-900 dark:text-white">{isLoading ? 'Finding shared locations…' : 'Waiting for locations'}</p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Both people need to allow location access while this sharing session is active.</p>
          </div>
        )}
      </div>

      <footer className="shrink-0 p-3 pb-[max(12px,env(safe-area-inset-bottom))] bg-white/90 dark:bg-slate-900/95 backdrop-blur-xl border-t border-slate-200 dark:border-white/10 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-xl p-2.5 bg-blue-50 dark:bg-blue-950/50 border border-blue-100 dark:border-blue-900/60 min-w-0">
            <p className="text-[11px] font-semibold text-blue-800 dark:text-blue-200 truncate">You</p>
            <p className="text-[10px] text-blue-700/80 dark:text-blue-300/80 truncate">{ownLocation ? ageLabel(ownLocation.capturedAt) : isPublishing ? 'Waiting for GPS…' : 'No location yet'}</p>
          </div>
          <div className="rounded-xl p-2.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-900/60 min-w-0">
            <p className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 truncate">{peerName}</p>
            <p className="text-[10px] text-emerald-700/80 dark:text-emerald-300/80 truncate">{peerLocation ? ageLabel(peerLocation.capturedAt) : 'Waiting for their GPS…'}</p>
          </div>
        </div>
        {error && <p role="status" className="text-[11px] text-rose-600 dark:text-rose-300">{error}</p>}
      </footer>
    </section>
  );
}
