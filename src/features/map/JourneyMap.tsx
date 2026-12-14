import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import {
  Map as MapLibreMap,
  setWorkerUrl,
  type GeoJSONSource,
  type MapMouseEvent,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { Crosshair, Maximize2, Minus, Plus, WifiOff } from 'lucide-react';
import type {
  GeoCoordinate,
  GeoJsonFeatureCollection,
  GeoJsonLineStringGeometry,
  GeoJsonPointGeometry,
} from '../../types/journey';
import type { ThemeMode } from '../../types/settings';
import { computeRouteBounds } from '../../utils/geo';
import {
  clearMarkerMotion,
  createMarkerMotionState,
  haltMarkerMotion,
  pushMarkerTarget,
  reconcileMarkerOnResume,
  stepMarkerMotion,
  type SmoothMarkerFrame,
  type SmoothMarkerMotionState,
  type SmoothMarkerTarget,
} from '../../utils/markerMotion';
import {
  ACCURACY_FILL_PAINT,
  ACCURACY_STROKE_PAINT,
  DEFAULT_ACCURACY_STALE_AGE_MS,
  reconcileAccuracyCircleSource,
  resolveJourneyAccuracyCircleSpec,
} from './accuracyVisualization';
import { decideLiveCameraFollow } from './cameraFollow';

setWorkerUrl(maplibreWorkerUrl);

export interface JourneyMapHandle {
  updatePlaybackOverlay: (params: {
    progressiveCoordinates: [number, number][];
    markerCoordinate: [number, number] | null;
  }) => void;
  fitRouteBounds: () => void;
  recenterOnPosition: (coord: GeoCoordinate) => void;
}

interface JourneyMapProps {
  theme: ThemeMode;
  mode: 'live' | 'details' | 'playback';
  /** Full route coordinates [lng, lat][] */
  routeCoordinates: [number, number][];
  /** Optional progressive coordinates [lng, lat][] for initial playback render */
  progressiveCoordinates?: [number, number][];
  startCoordinate?: GeoCoordinate | null;
  finishCoordinate?: GeoCoordinate | null;
  currentCoordinate?: GeoCoordinate | null;
  currentAccuracyMeters?: number | null;
  currentHeadingDegrees?: number | null;
  currentSpeedMps?: number | null;
  currentTimestampMs?: number | null;
  isSignalLost?: boolean;
  inspectedCoordinate?: GeoCoordinate | null;
  followCurrentPosition?: boolean;
  onUserFollowInterrupt?: () => void;
  onLocateCurrentPosition?: () => void;
  onRouteCoordinateClick?: (coord: GeoCoordinate) => void;
  className?: string;
}

function createGeoJsonLine(
  coords: [number, number][]
): GeoJsonFeatureCollection<GeoJsonLineStringGeometry> {
  return {
    type: 'FeatureCollection',
    features:
      coords.length >= 2
        ? [
            {
              type: 'Feature',
              properties: {},
              geometry: {
                type: 'LineString',
                coordinates: coords,
              },
            },
          ]
        : [],
  };
}

function createGeoJsonPoint(
  coord: GeoCoordinate | [number, number] | null | undefined,
  headingDegrees: number | null = null,
  hasHeading = false
): GeoJsonFeatureCollection<GeoJsonPointGeometry> {
  if (!coord) {
    return { type: 'FeatureCollection', features: [] };
  }
  const lngLat: [number, number] = Array.isArray(coord)
    ? coord
    : [coord.longitude, coord.latitude];
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {
          heading: headingDegrees ?? 0,
          hasHeading: Boolean(hasHeading && headingDegrees !== null),
        },
        geometry: {
          type: 'Point',
          coordinates: lngLat,
        },
      },
    ],
  };
}

function registerHeadingChevronImage(map: MapLibreMap): void {
  if (typeof document === 'undefined' || map.hasImage('current-heading-chevron')) {
    return;
  }
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const cx = size / 2;
  const cy = size / 2;

  // Soft directional beam cone pointing North (0 deg)
  const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 29);
  grad.addColorStop(0, 'rgba(37, 99, 235, 0.36)');
  grad.addColorStop(1, 'rgba(37, 99, 235, 0.0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, 29, -Math.PI * 0.72, -Math.PI * 0.28);
  ctx.closePath();
  ctx.fill();

  // Crisp forward chevron just outside the 8px marker rim
  ctx.fillStyle = '#2563EB';
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(cx, 5);
  ctx.lineTo(cx + 8, 17);
  ctx.lineTo(cx, 13.5);
  ctx.lineTo(cx - 8, 17);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  const imageData = ctx.getImageData(0, 0, size, size);
  map.addImage('current-heading-chevron', {
    width: size,
    height: size,
    data: imageData.data,
  });
}

const DEFAULT_CENTER: [number, number] = [-122.444, 37.805];
const EMPTY_ROUTE_COORDINATES: [number, number][] = [];

export const JourneyMap = memo(forwardRef<JourneyMapHandle, JourneyMapProps>(
  function JourneyMap(
    {
      theme,
      mode,
      routeCoordinates,
      progressiveCoordinates = EMPTY_ROUTE_COORDINATES,
      startCoordinate,
      finishCoordinate,
      currentCoordinate,
      currentAccuracyMeters,
      currentHeadingDegrees = null,
      currentSpeedMps = null,
      currentTimestampMs = null,
      isSignalLost = false,
      inspectedCoordinate,
      followCurrentPosition = true,
      onUserFollowInterrupt,
      onLocateCurrentPosition,
      onRouteCoordinateClick,
      className = '',
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const mapRef = useRef<MapLibreMap | null>(null);
    const mapLoadedRef = useRef(false);
    const hasAutoCenteredRef = useRef(false);
    const userDraggingRef = useRef(false);
    const userZoomingOrRotatingRef = useRef(false);
    const programmaticAnimatingRef = useRef(false);
    const gestureCooldownUntilRef = useRef(0);
    const lastCameraUpdateMsRef = useRef(0);
    const followPositionRef = useRef(followCurrentPosition);
    followPositionRef.current = followCurrentPosition;
    const onUserFollowInterruptRef = useRef(onUserFollowInterrupt);
    onUserFollowInterruptRef.current = onUserFollowInterrupt;
    const modeRef = useRef(mode);
    modeRef.current = mode;

    const motionStateRef = useRef<SmoothMarkerMotionState>(createMarkerMotionState());
    const liveRafIdRef = useRef<number | null>(null);
    const latestLiveTargetRef = useRef<SmoothMarkerTarget | null>(null);
    const fallbackTimestampCoordRef = useRef<{ lat: number; lng: number; ts: number } | null>(null);
    const authoritativeAccuracyRef = useRef<{
      coordinate: GeoCoordinate | null | undefined;
      accuracyMeters: number | null | undefined;
      timestampMs: number | null | undefined;
      isSignalLost: boolean;
    }>({
      coordinate: currentCoordinate,
      accuracyMeters: currentAccuracyMeters,
      timestampMs: currentTimestampMs,
      isSignalLost,
    });
    authoritativeAccuracyRef.current = {
      coordinate: currentCoordinate,
      accuracyMeters: currentAccuracyMeters,
      timestampMs: currentTimestampMs,
      isSignalLost,
    };
    const lastAccuracyRenderKeyRef = useRef<string>('');

    const onRouteClickRef = useRef(onRouteCoordinateClick);
    onRouteClickRef.current = onRouteCoordinateClick;

    const routeCoordsRef = useRef(routeCoordinates);
    routeCoordsRef.current = routeCoordinates;

    const [tilesUnavailable, setTilesUnavailable] = useState<boolean>(
      typeof navigator !== 'undefined' ? !navigator.onLine : false
    );
    const tileFailureCountRef = useRef(0);

    const stopLiveAnimationLoop = useCallback(() => {
      if (liveRafIdRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(liveRafIdRef.current);
      }
      liveRafIdRef.current = null;
    }, []);

    const syncAuthoritativeAccuracyCircle = useCallback(() => {
      const map = mapRef.current;
      if (!map || !mapLoadedRef.current) return;
      const auth = authoritativeAccuracyRef.current;
      const spec = resolveJourneyAccuracyCircleSpec({
        mode: modeRef.current,
        coordinate: auth.coordinate,
        accuracyMeters: auth.accuracyMeters,
        timestampMs: auth.timestampMs,
        isSignalLost: auth.isSignalLost,
        nowMs: Date.now(),
      });
      const accSrc = map.getSource('accuracy-circle') as GeoJSONSource | undefined;
      const { nextRenderKey } = reconcileAccuracyCircleSource({
        source: accSrc,
        previousRenderKey: lastAccuracyRenderKeyRef.current,
        specs: [spec],
      });
      lastAccuracyRenderKeyRef.current = nextRenderKey;
    }, []);

    const applyVisualFrame = useCallback((frame: SmoothMarkerFrame | null) => {
      const map = mapRef.current;
      if (!map || !mapLoadedRef.current) return;
      const currentSrc = map.getSource('current-point') as GeoJSONSource | undefined;

      if (!frame) {
        currentSrc?.setData(createGeoJsonPoint(null));
        return;
      }

      const coord = { latitude: frame.latitude, longitude: frame.longitude };
      currentSrc?.setData(createGeoJsonPoint(coord, frame.headingDegrees, frame.hasHeading));

      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const center = map.getCenter();
      const followAction = decideLiveCameraFollow({
        mode: modeRef.current,
        followCurrentPosition: followPositionRef.current,
        hasAutoCentered: hasAutoCenteredRef.current,
        isUserInteracting:
          userDraggingRef.current || userZoomingOrRotatingRef.current || map.isZooming(),
        isProgrammaticAnimating: programmaticAnimatingRef.current,
        nowMs,
        gestureCooldownUntilMs: gestureCooldownUntilRef.current,
        lastCameraUpdateMs: lastCameraUpdateMsRef.current,
        targetLat: frame.latitude,
        targetLng: frame.longitude,
        currentCenterLat: center.lat,
        currentCenterLng: center.lng,
        currentZoom: map.getZoom(),
      });

      if (followAction.kind === 'initial_center') {
        hasAutoCenteredRef.current = true;
        lastCameraUpdateMsRef.current = nowMs;
        map.jumpTo({
          center: followAction.center,
          zoom: followAction.zoom,
        });
      } else if (followAction.kind === 'follow_jump') {
        lastCameraUpdateMsRef.current = nowMs;
        map.jumpTo({
          center: followAction.center,
        });
      }
    }, []);

    const fitBoundsInternal = useCallback(() => {
      const map = mapRef.current;
      if (!map || !mapLoadedRef.current) return;
      const coords = routeCoordsRef.current;
      const bounds = computeRouteBounds(coords);
      if (bounds) {
        const [[minLng, minLat], [maxLng, maxLat]] = bounds;
        if (Math.abs(maxLng - minLng) < 1e-5 && Math.abs(maxLat - minLat) < 1e-5) {
          map.easeTo({ center: [minLng, minLat], zoom: 16, duration: 400 });
        } else {
          map.fitBounds(bounds, {
            padding: { top: 84, right: 56, bottom: 130, left: 56 },
            maxZoom: 17,
            duration: 450,
          });
        }
      }
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        updatePlaybackOverlay: ({ progressiveCoordinates: prog, markerCoordinate }) => {
          const map = mapRef.current;
          if (!map || !mapLoadedRef.current) return;
          const progSrc = map.getSource('active-route') as GeoJSONSource | undefined;
          const markerSrc = map.getSource('current-point') as GeoJSONSource | undefined;
          if (progSrc) {
            progSrc.setData(createGeoJsonLine(prog));
          }
          if (markerSrc) {
            markerSrc.setData(createGeoJsonPoint(markerCoordinate));
          }
        },
        fitRouteBounds: fitBoundsInternal,
        recenterOnPosition: (coord: GeoCoordinate) => {
          const map = mapRef.current;
          if (!map) return;
          programmaticAnimatingRef.current = true;
          map.easeTo({
            center: [coord.longitude, coord.latitude],
            zoom: Math.max(map.getZoom(), 16),
            duration: 450,
          });
        },
      }),
      [fitBoundsInternal]
    );

    // Online / offline listeners
    useEffect(() => {
      const handleOffline = () => setTilesUnavailable(true);
      const handleOnline = () => {
        tileFailureCountRef.current = 0;
        setTilesUnavailable(false);
      };
      window.addEventListener('offline', handleOffline);
      window.addEventListener('online', handleOnline);
      return () => {
        window.removeEventListener('offline', handleOffline);
        window.removeEventListener('online', handleOnline);
      };
    }, []);

    // Initialize MapLibre GL JS once
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const initialCenter: [number, number] = currentCoordinate
        ? [currentCoordinate.longitude, currentCoordinate.latitude]
        : startCoordinate
          ? [startCoordinate.longitude, startCoordinate.latitude]
          : routeCoordinates[0] ?? DEFAULT_CENTER;

      const map = new MapLibreMap({
        container: el,
        center: initialCenter,
        zoom: 15,
        attributionControl: { compact: true },
        style: {
          version: 8,
          sources: {
            'osm-tiles': {
              type: 'raster',
              tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
              tileSize: 256,
              attribution: '© OpenStreetMap contributors',
            },
          },
          layers: [
            {
              id: 'basemap-osm',
              type: 'raster',
              source: 'osm-tiles',
              paint:
                theme === 'dark'
                  ? {
                      'raster-brightness-min': 0.02,
                      'raster-brightness-max': 0.34,
                      'raster-contrast': 0.35,
                      'raster-saturation': -0.65,
                    }
                  : {
                      'raster-brightness-min': 0,
                      'raster-brightness-max': 1,
                      'raster-contrast': 0,
                      'raster-saturation': 0,
                    },
            },
          ],
        },
      });

      mapRef.current = map;

      map.on('error', (evt: unknown) => {
        const sourceId = (evt as { sourceId?: string } | null)?.sourceId;
        if (sourceId === 'osm-tiles') {
          tileFailureCountRef.current += 1;
          if (tileFailureCountRef.current >= 2) {
            setTilesUnavailable(true);
          }
        }
      });

      map.on('sourcedata', (evt: { sourceId?: string; isSourceLoaded?: boolean }) => {
        if (evt.sourceId === 'osm-tiles' && evt.isSourceLoaded) {
          tileFailureCountRef.current = 0;
          setTilesUnavailable(false);
        }
      });

      map.on('dragstart', () => {
        userDraggingRef.current = true;
        programmaticAnimatingRef.current = false;
        if (modeRef.current === 'live' && followPositionRef.current) {
          onUserFollowInterruptRef.current?.();
        }
      });
      map.on('dragend', () => {
        userDraggingRef.current = false;
        gestureCooldownUntilRef.current =
          (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 350;
      });
      const markUserGestureStart = (event: { originalEvent?: unknown }) => {
        if (event.originalEvent) {
          userZoomingOrRotatingRef.current = true;
          programmaticAnimatingRef.current = false;
        }
      };
      const markUserGestureEnd = () => {
        if (userZoomingOrRotatingRef.current) {
          userZoomingOrRotatingRef.current = false;
          gestureCooldownUntilRef.current =
            (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 380;
        }
      };
      map.on('zoomstart', markUserGestureStart);
      map.on('zoomend', markUserGestureEnd);
      map.on('rotatestart', markUserGestureStart);
      map.on('rotateend', markUserGestureEnd);
      map.on('pitchstart', markUserGestureStart);
      map.on('pitchend', markUserGestureEnd);
      map.on('moveend', () => {
        programmaticAnimatingRef.current = false;
      });

      map.on('load', () => {
        mapLoadedRef.current = true;
        registerHeadingChevronImage(map);

        map.addSource('accuracy-circle', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addSource('reference-route', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addSource('active-route', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addSource('start-point', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addSource('finish-point', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addSource('current-point', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });
        map.addSource('inspected-point', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
        });

        lastAccuracyRenderKeyRef.current = 'empty';

        // GPS accuracy radius fill & stroke (tiered good/fair/poor styling, visual cap applied)
        map.addLayer({
          id: 'accuracy-fill',
          type: 'fill',
          source: 'accuracy-circle',
          paint: ACCURACY_FILL_PAINT,
        });
        map.addLayer({
          id: 'accuracy-stroke',
          type: 'line',
          source: 'accuracy-circle',
          paint: ACCURACY_STROKE_PAINT,
        });

        // Reference route (full route behind playback or main route in details)
        map.addLayer({
          id: 'reference-route-casing',
          type: 'line',
          source: 'reference-route',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#FFFFFF',
            'line-width': 7,
            'line-opacity': 0.55,
          },
        });
        map.addLayer({
          id: 'reference-route-line',
          type: 'line',
          source: 'reference-route',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#2563EB',
            'line-width': 4,
            'line-opacity': 0.9,
          },
        });

        // Wide invisible hit-target line for effortless touch/click route inspection
        map.addLayer({
          id: 'reference-route-hit',
          type: 'line',
          source: 'reference-route',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#000000',
            'line-width': 26,
            'line-opacity': 0,
          },
        });

        // Active / progressive route line
        map.addLayer({
          id: 'active-route-casing',
          type: 'line',
          source: 'active-route',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#FFFFFF',
            'line-width': 8,
            'line-opacity': 0.85,
          },
        });
        map.addLayer({
          id: 'active-route-line',
          type: 'line',
          source: 'active-route',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#2563EB',
            'line-width': 5,
            'line-opacity': 1,
          },
        });

        // Green starting marker
        map.addLayer({
          id: 'start-point-marker',
          type: 'circle',
          source: 'start-point',
          paint: {
            'circle-radius': 8,
            'circle-color': '#10B981',
            'circle-stroke-width': 2.5,
            'circle-stroke-color': '#FFFFFF',
          },
        });

        // Crimson finish marker
        map.addLayer({
          id: 'finish-point-marker',
          type: 'circle',
          source: 'finish-point',
          paint: {
            'circle-radius': 8,
            'circle-color': '#E11D48',
            'circle-stroke-width': 2.5,
            'circle-stroke-color': '#FFFFFF',
          },
        });

        // Current position / moving playback marker + directional heading chevron
        map.addLayer({
          id: 'current-point-halo',
          type: 'circle',
          source: 'current-point',
          paint: {
            'circle-radius': 14,
            'circle-color': '#2563EB',
            'circle-opacity': 0.22,
          },
        });
        map.addLayer({
          id: 'current-point-heading',
          type: 'symbol',
          source: 'current-point',
          layout: {
            'icon-image': 'current-heading-chevron',
            'icon-size': 0.9,
            'icon-rotate': ['coalesce', ['get', 'heading'], 0],
            'icon-rotation-alignment': 'map',
            'icon-pitch-alignment': 'map',
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
          },
          paint: {
            'icon-opacity': ['case', ['boolean', ['get', 'hasHeading'], false], 0.95, 0],
          },
        });
        map.addLayer({
          id: 'current-point-marker',
          type: 'circle',
          source: 'current-point',
          paint: {
            'circle-radius': 8,
            'circle-color': '#2563EB',
            'circle-stroke-width': 3,
            'circle-stroke-color': '#FFFFFF',
          },
        });

        // Inspected route point marker
        map.addLayer({
          id: 'inspected-point-marker',
          type: 'circle',
          source: 'inspected-point',
          paint: {
            'circle-radius': 8.5,
            'circle-color': '#F59E0B',
            'circle-stroke-width': 3,
            'circle-stroke-color': '#FFFFFF',
          },
        });

        // Cursor affordance near route
        map.on('mouseenter', 'reference-route-hit', () => {
          if (onRouteClickRef.current) {
            map.getCanvas().style.cursor = 'pointer';
          }
        });
        map.on('mouseleave', 'reference-route-hit', () => {
          map.getCanvas().style.cursor = '';
        });

        map.on('click', (evt: MapMouseEvent) => {
          if (!onRouteClickRef.current) return;
          onRouteClickRef.current({
            latitude: evt.lngLat.lat,
            longitude: evt.lngLat.lng,
          });
        });

        // Sync initial data once loaded
        if (routeCoordsRef.current.length >= 2) {
          fitBoundsInternal();
        }
      });

      return () => {
        stopLiveAnimationLoop();
        motionStateRef.current = clearMarkerMotion();
        mapLoadedRef.current = false;
        map.remove();
        mapRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Switch light/dark basemap paint tuning without tearing down map or sources
    useEffect(() => {
      const map = mapRef.current;
      if (!map || !mapLoadedRef.current) return;
      if (map.getLayer('basemap-osm')) {
        map.setPaintProperty(
          'basemap-osm',
          'raster-brightness-min',
          theme === 'dark' ? 0.02 : 0
        );
        map.setPaintProperty(
          'basemap-osm',
          'raster-brightness-max',
          theme === 'dark' ? 0.34 : 1
        );
        map.setPaintProperty(
          'basemap-osm',
          'raster-contrast',
          theme === 'dark' ? 0.35 : 0
        );
        map.setPaintProperty(
          'basemap-osm',
          'raster-saturation',
          theme === 'dark' ? -0.65 : 0
        );
      }
      if (map.getLayer('active-route-casing')) {
        map.setPaintProperty(
          'active-route-casing',
          'line-color',
          theme === 'dark' ? '#0F172A' : '#FFFFFF'
        );
      }
      if (map.getLayer('reference-route-casing')) {
        map.setPaintProperty(
          'reference-route-casing',
          'line-color',
          theme === 'dark' ? '#0F172A' : '#FFFFFF'
        );
      }
    }, [theme]);

    // Route geometry changes independently from live GPS marker updates.
    useEffect(() => {
      const map = mapRef.current;
      if (!map) return;
      const applyRouteUpdates = () => {
        if (!mapLoadedRef.current) return;
        const refSrc = map.getSource('reference-route') as GeoJSONSource | undefined;
        const activeSrc = map.getSource('active-route') as GeoJSONSource | undefined;

        if (mode === 'live') {
          refSrc?.setData(createGeoJsonLine([]));
          activeSrc?.setData(createGeoJsonLine(routeCoordinates));
        } else if (mode === 'details') {
          refSrc?.setData(createGeoJsonLine(routeCoordinates));
          activeSrc?.setData(createGeoJsonLine([]));
          if (map.getLayer('reference-route-line')) {
            map.setPaintProperty('reference-route-line', 'line-opacity', 0.92);
            map.setPaintProperty('reference-route-line', 'line-width', 4.5);
          }
        } else {
          refSrc?.setData(createGeoJsonLine(routeCoordinates));
          activeSrc?.setData(createGeoJsonLine(progressiveCoordinates));
          if (map.getLayer('reference-route-line')) {
            map.setPaintProperty('reference-route-line', 'line-opacity', 0.32);
            map.setPaintProperty('reference-route-line', 'line-width', 3.5);
          }
        }
      };

      if (mapLoadedRef.current) {
        applyRouteUpdates();
        return;
      }
      let waitingForLoad = true;
      const handleLoad = () => {
        waitingForLoad = false;
        applyRouteUpdates();
      };
      map.once('load', handleLoad);
      return () => {
        if (waitingForLoad) map.off('load', handleLoad);
      };
    }, [mode, routeCoordinates, mode === 'playback' ? progressiveCoordinates : EMPTY_ROUTE_COORDINATES]);

    // Static route markers do not need to be rewritten for every GPS fix.
    useEffect(() => {
      const map = mapRef.current;
      if (!map) return;
      const applyStaticPointUpdates = () => {
        if (!mapLoadedRef.current) return;
        const startSrc = map.getSource('start-point') as GeoJSONSource | undefined;
        const finishSrc = map.getSource('finish-point') as GeoJSONSource | undefined;
        const inspectedSrc = map.getSource('inspected-point') as GeoJSONSource | undefined;
        startSrc?.setData(createGeoJsonPoint(startCoordinate));
        finishSrc?.setData(createGeoJsonPoint(finishCoordinate));
        inspectedSrc?.setData(createGeoJsonPoint(inspectedCoordinate));
      };

      if (mapLoadedRef.current) {
        applyStaticPointUpdates();
        return;
      }
      let waitingForLoad = true;
      const handleLoad = () => {
        waitingForLoad = false;
        applyStaticPointUpdates();
      };
      map.once('load', handleLoad);
      return () => {
        if (waitingForLoad) map.off('load', handleLoad);
      };
    }, [startCoordinate, finishCoordinate, inspectedCoordinate]);

    // Reconcile marker cleanly when returning from background tab/webview suspension
    useEffect(() => {
      if (typeof document === 'undefined') return;
      const handleVisibilityChange = () => {
        if (document.visibilityState !== 'visible' || modeRef.current !== 'live') {
          return;
        }
        stopLiveAnimationLoop();
        const reconciled = reconcileMarkerOnResume(
          motionStateRef.current,
          latestLiveTargetRef.current,
          performance.now()
        );
        motionStateRef.current = reconciled;
        const { state: settled, frame } = stepMarkerMotion(reconciled, performance.now());
        motionStateRef.current = settled;
        applyVisualFrame(frame);
      };
      document.addEventListener('visibilitychange', handleVisibilityChange);
      return () => {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }, [applyVisualFrame, stopLiveAnimationLoop]);

    // Smooth visual Layer-C interpolation for live position & heading via requestAnimationFrame.
    useEffect(() => {
      const map = mapRef.current;
      if (!map) return;

      const startLoopIfAnimating = () => {
        if (!motionStateRef.current.isAnimating || liveRafIdRef.current !== null || typeof window === 'undefined') {
          return;
        }
        const tick = (frameNow: number) => {
          if (modeRef.current !== 'live') {
            liveRafIdRef.current = null;
            return;
          }
          const nowMs = typeof performance !== 'undefined' ? performance.now() : frameNow;
          const { state: nextState, frame } = stepMarkerMotion(motionStateRef.current, nowMs);
          motionStateRef.current = nextState;
          applyVisualFrame(frame);
          if (nextState.isAnimating) {
            liveRafIdRef.current = window.requestAnimationFrame(tick);
          } else {
            liveRafIdRef.current = null;
          }
        };
        liveRafIdRef.current = window.requestAnimationFrame(tick);
      };

      const applyLivePositionUpdates = () => {
        if (!mapLoadedRef.current) return;

        if (mode !== 'live') {
          stopLiveAnimationLoop();
          motionStateRef.current = clearMarkerMotion();
          latestLiveTargetRef.current = null;
          if (mode === 'details') {
            applyVisualFrame(null);
          }
          return;
        }

        if (isSignalLost) {
          stopLiveAnimationLoop();
          motionStateRef.current = haltMarkerMotion(motionStateRef.current);
          const { state: halted, frame } = stepMarkerMotion(motionStateRef.current, performance.now());
          motionStateRef.current = halted;
          applyVisualFrame(frame);
          return;
        }

        if (!currentCoordinate) {
          stopLiveAnimationLoop();
          motionStateRef.current = clearMarkerMotion();
          latestLiveTargetRef.current = null;
          applyVisualFrame(null);
          return;
        }

        let effectiveTs = currentTimestampMs;
        if (!effectiveTs || !Number.isFinite(effectiveTs) || effectiveTs <= 0) {
          const prevFallback = fallbackTimestampCoordRef.current;
          if (
            prevFallback &&
            prevFallback.lat === currentCoordinate.latitude &&
            prevFallback.lng === currentCoordinate.longitude
          ) {
            effectiveTs = prevFallback.ts;
          } else {
            effectiveTs = Date.now();
            fallbackTimestampCoordRef.current = {
              lat: currentCoordinate.latitude,
              lng: currentCoordinate.longitude,
              ts: effectiveTs,
            };
          }
        }

        const target: SmoothMarkerTarget = {
          latitude: currentCoordinate.latitude,
          longitude: currentCoordinate.longitude,
          accuracyMeters: currentAccuracyMeters ?? null,
          headingDegrees: currentHeadingDegrees ?? null,
          speedMps: currentSpeedMps ?? null,
          timestampMs: effectiveTs,
        };
        latestLiveTargetRef.current = target;

        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const pushed = pushMarkerTarget(motionStateRef.current, target, nowMs);
        const { state: stepped, frame } = stepMarkerMotion(pushed, nowMs);
        motionStateRef.current = stepped;
        applyVisualFrame(frame);
        startLoopIfAnimating();
      };

      if (mapLoadedRef.current) {
        applyLivePositionUpdates();
        return;
      }
      let waitingForLoad = true;
      const handleLoad = () => {
        waitingForLoad = false;
        applyLivePositionUpdates();
      };
      map.once('load', handleLoad);
      return () => {
        if (waitingForLoad) map.off('load', handleLoad);
      };
    }, [
      mode,
      currentCoordinate,
      currentAccuracyMeters,
      currentHeadingDegrees,
      currentSpeedMps,
      currentTimestampMs,
      isSignalLost,
      applyVisualFrame,
      stopLiveAnimationLoop,
    ]);

    // Sync authoritative accuracy circle strictly from authoritative GPS fix state (decoupled from 60 Hz marker RAF)
    useEffect(() => {
      const map = mapRef.current;
      if (!map) return;

      let cancelled = false;
      const runSync = () => {
        if (cancelled || !mapLoadedRef.current) return;
        syncAuthoritativeAccuracyCircle();
      };

      let timerId: number | null = null;
      if (
        mode === 'live' &&
        !isSignalLost &&
        currentCoordinate &&
        typeof currentTimestampMs === 'number' &&
        Number.isFinite(currentTimestampMs) &&
        currentTimestampMs > 0 &&
        typeof window !== 'undefined'
      ) {
        const remainingMs = currentTimestampMs + DEFAULT_ACCURACY_STALE_AGE_MS - Date.now();
        if (remainingMs > 0) {
          timerId = window.setTimeout(() => {
            timerId = null;
            runSync();
          }, remainingMs + 50);
        }
      }

      if (mapLoadedRef.current) {
        runSync();
        return () => {
          cancelled = true;
          if (timerId !== null && typeof window !== 'undefined') {
            window.clearTimeout(timerId);
          }
        };
      }

      let waitingForLoad = true;
      const handleLoad = () => {
        waitingForLoad = false;
        runSync();
      };
      map.once('load', handleLoad);
      return () => {
        cancelled = true;
        if (waitingForLoad) map.off('load', handleLoad);
        if (timerId !== null && typeof window !== 'undefined') {
          window.clearTimeout(timerId);
        }
      };
    }, [
      mode,
      isSignalLost,
      currentCoordinate,
      currentTimestampMs,
      currentAccuracyMeters,
      syncAuthoritativeAccuracyCircle,
    ]);

    // Smoothly pan to current marker when user explicitly re-enables Following mode
    useEffect(() => {
      if (mode !== 'live' || !followCurrentPosition || !mapLoadedRef.current) return;
      const map = mapRef.current;
      const state = motionStateRef.current;
      if (!map || !state.hasPosition) return;
      if (userDraggingRef.current || userZoomingOrRotatingRef.current) return;
      const center = map.getCenter();
      const decision = decideLiveCameraFollow({
        mode,
        followCurrentPosition,
        hasAutoCentered: hasAutoCenteredRef.current,
        isUserInteracting: false,
        isProgrammaticAnimating: false,
        nowMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 1000,
        gestureCooldownUntilMs: 0,
        lastCameraUpdateMs: 0,
        targetLat: state.currentLat,
        targetLng: state.currentLng,
        currentCenterLat: center.lat,
        currentCenterLng: center.lng,
        currentZoom: map.getZoom(),
      });
      if (decision.kind === 'follow_jump') {
        programmaticAnimatingRef.current = true;
        map.easeTo({ center: decision.center, duration: 350 });
      }
    }, [mode, followCurrentPosition]);

    // Auto-fit bounds when entering details mode with a route
    useEffect(() => {
      if (mode === 'details' && routeCoordinates.length >= 2) {
        const map = mapRef.current;
        if (!map) return;
        if (mapLoadedRef.current) {
          fitBoundsInternal();
        } else {
          map.once('load', fitBoundsInternal);
        }
      }
    }, [mode, routeCoordinates, fitBoundsInternal]);

    const handleZoomIn = () => {
      mapRef.current?.zoomIn({ duration: 220 });
    };

    const handleZoomOut = () => {
      mapRef.current?.zoomOut({ duration: 220 });
    };

    const handleRecenter = () => {
      if (mode === 'live' && onLocateCurrentPosition) {
        onLocateCurrentPosition();
      } else if (mode === 'live' && currentCoordinate) {
        mapRef.current?.easeTo({
          center: [currentCoordinate.longitude, currentCoordinate.latitude],
          zoom: Math.max(mapRef.current.getZoom(), 16),
          duration: 450,
        });
      } else {
        fitBoundsInternal();
      }
    };

    return (
      <div
        className={`w3d-map-well relative w-full h-full overflow-hidden bg-slate-100 dark:bg-slate-900 ${className}`}
        data-testid="journey-map-container"
      >
        {/* Subtle coordinate grid visible when basemap tiles cannot load */}
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none opacity-40 dark:opacity-20"
          style={{
            backgroundImage:
              'linear-gradient(to right, rgba(148,163,184,0.22) 1px, transparent 1px), linear-gradient(to bottom, rgba(148,163,184,0.22) 1px, transparent 1px)',
            backgroundSize: '36px 36px',
          }}
        />

        <div ref={containerRef} className="w-full h-full" />

        {tilesUnavailable && (
          <div
            role="status"
            className="w3d-status-warning absolute top-3 left-1/2 -translate-x-1/2 z-20 max-w-md w-[calc(100%-2rem)] px-3.5 py-2.5 rounded-xl bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700/70 text-amber-900 dark:text-amber-100 shadow-sm flex items-center gap-2.5 text-xs"
          >
            <WifiOff className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              Map tiles are currently unavailable offline. GPS recording, route geometry, and local storage remain active.
            </span>
          </div>
        )}

        {/* Map Zoom & Recenter Controls */}
        <div className="absolute right-3 top-1/2 -translate-y-1/2 z-10 flex flex-col gap-1.5">
          <div className="w3d-map-group flex flex-col rounded-xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={handleZoomIn}
              aria-label="Zoom in map"
              className="w3d-map-group-btn w-11 h-11 flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors border-b border-slate-200 dark:border-slate-800 focus-visible:outline-2 focus-visible:outline-blue-600"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleZoomOut}
              aria-label="Zoom out map"
              className="w3d-map-group-btn w-11 h-11 flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
            >
              <Minus className="w-4 h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleRecenter}
            aria-label={mode === 'live' ? 'Recenter on current location' : 'Fit entire route'}
            className="w3d-map-btn w-11 h-11 rounded-xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border border-slate-200 dark:border-slate-800 shadow-sm flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            {mode === 'live' ? (
              <Crosshair className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
            ) : (
              <Maximize2 className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
            )}
          </button>
        </div>
      </div>
    );
  }
));
