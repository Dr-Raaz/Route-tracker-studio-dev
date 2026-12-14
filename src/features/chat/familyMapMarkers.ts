import type { Map as MapLibreMap } from 'maplibre-gl';
import type { LiveLocation } from '../../services/locationSharing/locationSharingService';
import type {
  GeoJsonFeatureCollection,
  GeoJsonPointGeometry,
} from '../../types/journey';
import type { SmoothMarkerFrame } from '../../utils/markerMotion';
import {
  distanceBetweenCoordsMeters,
  isValidCoordinatePair,
} from './sharedLocationMapHelpers';

export const FAMILY_MARKERS_SOURCE_ID = 'family-location-points';
export const FAMILY_MARKER_HALO_LAYER_ID = 'family-location-halo';
export const FAMILY_MARKER_HEADING_LAYER_ID = 'family-location-heading';
export const FAMILY_MARKER_CIRCLE_LAYER_ID = 'family-location-circle';
export const FAMILY_MARKER_LABEL_LAYER_ID = 'family-location-labels';

export const FAMILY_MARKER_LAYER_IDS = [
  FAMILY_MARKER_HALO_LAYER_ID,
  FAMILY_MARKER_HEADING_LAYER_ID,
  FAMILY_MARKER_CIRCLE_LAYER_ID,
  FAMILY_MARKER_LABEL_LAYER_ID,
] as const;

export const FAMILY_MARKER_OWN_COLOR = '#2563EB';
export const FAMILY_MARKER_PEER_COLOR = '#10B981';

export const FAMILY_HEADING_IMAGE_OWN = 'family-heading-own';
export const FAMILY_HEADING_IMAGE_PEER = 'family-heading-peer';

export interface FamilyMarkerDescriptor {
  userId: string;
  isOwn: boolean;
  role: 'own' | 'peer';
  label: string;
  labelImageId: string;
  labelOffset: [number, number];
  isCoLocated: boolean;
  latitude: number;
  longitude: number;
  circleRadius: number;
  haloRadius: number;
  headingDegrees: number;
  hasHeading: boolean;
  headingImageId: string;
  sortKey: number;
}

export interface GeoJsonPointSourceLike {
  setData(data: GeoJsonFeatureCollection<GeoJsonPointGeometry>): void;
}

export function buildFamilyLabelImageId(role: 'own' | 'peer', label: string): string {
  if (role === 'own') return 'family-label-own';
  let hash = 2166136261;
  for (let i = 0; i < label.length; i += 1) {
    hash ^= label.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `family-label-peer-${(hash >>> 0).toString(36)}`;
}

export function resolveFamilyMarkerDescriptors(params: {
  locations: readonly LiveLocation[];
  frames?: ReadonlyMap<string, SmoothMarkerFrame>;
  currentUserId: string;
  peerUserId: string | null | undefined;
  peerLabel: string;
  isPeerPaused?: boolean;
}): FamilyMarkerDescriptor[] {
  const {
    locations,
    frames,
    currentUserId,
    peerUserId,
    peerLabel,
    isPeerPaused = false,
  } = params;

  const byUserId = new Map<string, LiveLocation>();
  for (const location of locations) {
    if (!location || !location.userId) continue;
    if (!isValidCoordinatePair(location.latitude, location.longitude)) continue;

    const isOwn = Boolean(currentUserId && location.userId === currentUserId);
    const isCurrentPeer = Boolean(peerUserId && location.userId === peerUserId);
    if (!isOwn && !isCurrentPeer) continue;
    if (!isOwn && isPeerPaused) continue;

    // Keep latest entry per user if duplicate entries ever appear
    byUserId.set(location.userId, location);
  }

  const rawResolved: Array<{
    userId: string;
    isOwn: boolean;
    latitude: number;
    longitude: number;
    headingDegrees: number;
    hasHeading: boolean;
  }> = [];

  for (const location of byUserId.values()) {
    const isOwn = Boolean(currentUserId && location.userId === currentUserId);
    const frame = frames?.get(location.userId);
    const useFrameCoords =
      frame &&
      isValidCoordinatePair(frame.latitude, frame.longitude);

    const latitude = useFrameCoords ? frame.latitude : location.latitude;
    const longitude = useFrameCoords ? frame.longitude : location.longitude;

    let hasHeading = false;
    let headingDegrees = 0;
    if (frame) {
      if (frame.hasHeading && frame.headingDegrees !== null && Number.isFinite(frame.headingDegrees)) {
        hasHeading = true;
        headingDegrees = frame.headingDegrees;
      }
    } else if (
      typeof location.heading === 'number' &&
      Number.isFinite(location.heading) &&
      location.heading >= 0 &&
      location.heading <= 360
    ) {
      hasHeading = true;
      headingDegrees = location.heading;
    }

    rawResolved.push({
      userId: location.userId,
      isOwn,
      latitude,
      longitude,
      headingDegrees,
      hasHeading,
    });
  }

  const ownItem = rawResolved.find((item) => item.isOwn);
  const peerItem = rawResolved.find((item) => !item.isOwn);
  const isCoLocated =
    Boolean(ownItem && peerItem) &&
    distanceBetweenCoordsMeters(
      ownItem!.latitude,
      ownItem!.longitude,
      peerItem!.latitude,
      peerItem!.longitude
    ) < 15;

  const descriptors: FamilyMarkerDescriptor[] = rawResolved.map((item) => {
    const role: 'own' | 'peer' = item.isOwn ? 'own' : 'peer';
    const label = item.isOwn ? 'You' : peerLabel || 'Member';
    const labelOffset: [number, number] = isCoLocated
      ? item.isOwn
        ? [0, 25]
        : [0, -25]
      : [0, 24];
    const circleRadius = isCoLocated
      ? item.isOwn
        ? 7.5
        : 11
      : 8.5;
    const haloRadius = isCoLocated
      ? item.isOwn
        ? 13
        : 16.5
      : item.isOwn
        ? 15
        : 14;

    return {
      userId: item.userId,
      isOwn: item.isOwn,
      role,
      label,
      labelImageId: buildFamilyLabelImageId(role, label),
      labelOffset,
      isCoLocated,
      latitude: item.latitude,
      longitude: item.longitude,
      circleRadius,
      haloRadius,
      headingDegrees: item.headingDegrees,
      hasHeading: item.hasHeading,
      headingImageId: item.isOwn ? FAMILY_HEADING_IMAGE_OWN : FAMILY_HEADING_IMAGE_PEER,
      sortKey: item.isOwn ? 2 : 1,
    };
  });

  // Render peer before own so own pin always sits cleanly on top
  descriptors.sort((a, b) => a.sortKey - b.sortKey);
  return descriptors;
}

export function buildFamilyMarkersGeoJson(
  descriptors: readonly FamilyMarkerDescriptor[]
): GeoJsonFeatureCollection<GeoJsonPointGeometry> {
  return {
    type: 'FeatureCollection',
    features: descriptors.map((descriptor) => ({
      type: 'Feature',
      properties: {
        userId: descriptor.userId,
        isOwn: descriptor.isOwn,
        role: descriptor.role,
        label: descriptor.label,
        labelImageId: descriptor.labelImageId,
        isCoLocated: descriptor.isCoLocated,
        circleRadius: descriptor.circleRadius,
        haloRadius: descriptor.haloRadius,
        headingDegrees: descriptor.headingDegrees,
        hasHeading: descriptor.hasHeading,
        headingImageId: descriptor.headingImageId,
        sortKey: descriptor.sortKey,
      },
      geometry: {
        type: 'Point',
        coordinates: [descriptor.longitude, descriptor.latitude],
      },
    })),
  };
}

export function computeFamilyMarkersRenderKey(
  descriptors: readonly FamilyMarkerDescriptor[]
): string {
  if (descriptors.length === 0) return 'empty';
  return descriptors
    .map(
      (d) =>
        `${d.role}:${d.userId}:${d.latitude.toFixed(7)},${d.longitude.toFixed(7)}:${d.circleRadius}:${d.haloRadius}:${d.labelOffset[0]},${d.labelOffset[1]}:${d.hasHeading ? d.headingDegrees.toFixed(1) : 'nh'}:${d.labelImageId}:${d.label}`
    )
    .join('|');
}

export function reconcileFamilyMarkerSource(params: {
  source: GeoJsonPointSourceLike | undefined;
  previousRenderKey: string;
  descriptors: readonly FamilyMarkerDescriptor[];
}): { nextRenderKey: string; updated: boolean } {
  if (!params.source) {
    return { nextRenderKey: params.previousRenderKey, updated: false };
  }
  const nextRenderKey = computeFamilyMarkersRenderKey(params.descriptors);
  if (nextRenderKey === params.previousRenderKey) {
    return { nextRenderKey, updated: false };
  }
  params.source.setData(buildFamilyMarkersGeoJson(params.descriptors));
  return { nextRenderKey, updated: true };
}

function registerHeadingChevron(
  map: MapLibreMap,
  imageId: string,
  fillRgb: string,
  fillHex: string
): void {
  if (typeof document === 'undefined' || map.hasImage(imageId)) return;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const cx = size / 2;
  const cy = size / 2;

  const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 29);
  grad.addColorStop(0, `rgba(${fillRgb}, 0.36)`);
  grad.addColorStop(1, `rgba(${fillRgb}, 0.0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.arc(cx, cy, 29, -Math.PI * 0.72, -Math.PI * 0.28);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = fillHex;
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
  map.addImage(imageId, {
    width: size,
    height: size,
    data: imageData.data,
  });
}

export function registerFamilyHeadingChevronImages(map: MapLibreMap): void {
  registerHeadingChevron(map, FAMILY_HEADING_IMAGE_OWN, '37, 99, 235', FAMILY_MARKER_OWN_COLOR);
  registerHeadingChevron(map, FAMILY_HEADING_IMAGE_PEER, '16, 185, 129', FAMILY_MARKER_PEER_COLOR);
}

function createLabelBadgeImage(label: string, isOwn: boolean): {
  width: number;
  height: number;
  data: Uint8ClampedArray;
} | null {
  if (typeof document === 'undefined') return null;
  const scale = 2;
  const displayText = label.length > 22 ? `${label.slice(0, 21)}…` : label;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const font = '600 11px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.font = font;
  const textWidth = Math.ceil(ctx.measureText(displayText).width);

  const horizontalPadding = 8;
  const dotRadius = 3;
  const dotGap = 5;
  const logicalWidth = Math.max(38, textWidth + horizontalPadding * 2 + dotRadius * 2 + dotGap);
  const logicalHeight = 22;

  canvas.width = logicalWidth * scale;
  canvas.height = logicalHeight * scale;
  ctx.scale(scale, scale);

  const r = 8;
  const w = logicalWidth - 2;
  const h = logicalHeight - 2;
  const x = 1;
  const y = 1;

  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();

  ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.stroke();

  // Role color indicator dot inside label pill
  ctx.beginPath();
  ctx.arc(x + horizontalPadding + dotRadius, logicalHeight / 2, dotRadius, 0, Math.PI * 2);
  ctx.fillStyle = isOwn ? FAMILY_MARKER_OWN_COLOR : FAMILY_MARKER_PEER_COLOR;
  ctx.fill();

  ctx.font = font;
  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.fillText(displayText, x + horizontalPadding + dotRadius * 2 + dotGap, logicalHeight / 2 + 0.5);

  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return {
    width: canvas.width,
    height: canvas.height,
    data: imgData.data,
  };
}

export function ensureFamilyLabelBadgeImages(
  map: MapLibreMap,
  descriptors: readonly FamilyMarkerDescriptor[]
): void {
  if (typeof document === 'undefined') return;
  for (const descriptor of descriptors) {
    if (map.hasImage(descriptor.labelImageId)) continue;
    const badge = createLabelBadgeImage(descriptor.label, descriptor.isOwn);
    if (!badge) continue;
    map.addImage(descriptor.labelImageId, badge, { pixelRatio: 2 });
  }
}

export function installFamilyMarkerLayers(map: MapLibreMap): void {
  registerFamilyHeadingChevronImages(map);

  if (!map.getSource(FAMILY_MARKERS_SOURCE_ID)) {
    map.addSource(FAMILY_MARKERS_SOURCE_ID, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }

  if (!map.getLayer(FAMILY_MARKER_HALO_LAYER_ID)) {
    map.addLayer({
      id: FAMILY_MARKER_HALO_LAYER_ID,
      type: 'circle',
      source: FAMILY_MARKERS_SOURCE_ID,
      layout: {
        'circle-sort-key': ['coalesce', ['get', 'sortKey'], 1],
      },
      paint: {
        'circle-radius': ['coalesce', ['get', 'haloRadius'], 14],
        'circle-color': [
          'case',
          ['boolean', ['get', 'isOwn'], false],
          FAMILY_MARKER_OWN_COLOR,
          FAMILY_MARKER_PEER_COLOR,
        ],
        'circle-opacity': 0.22,
      },
    });
  }

  if (!map.getLayer(FAMILY_MARKER_HEADING_LAYER_ID)) {
    map.addLayer({
      id: FAMILY_MARKER_HEADING_LAYER_ID,
      type: 'symbol',
      source: FAMILY_MARKERS_SOURCE_ID,
      layout: {
        'icon-image': ['coalesce', ['get', 'headingImageId'], FAMILY_HEADING_IMAGE_OWN],
        'icon-size': 0.9,
        'icon-rotate': ['coalesce', ['get', 'headingDegrees'], 0],
        'icon-rotation-alignment': 'map',
        'icon-pitch-alignment': 'map',
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['coalesce', ['get', 'sortKey'], 1],
      },
      paint: {
        'icon-opacity': ['case', ['boolean', ['get', 'hasHeading'], false], 0.95, 0],
      },
    });
  }

  if (!map.getLayer(FAMILY_MARKER_CIRCLE_LAYER_ID)) {
    map.addLayer({
      id: FAMILY_MARKER_CIRCLE_LAYER_ID,
      type: 'circle',
      source: FAMILY_MARKERS_SOURCE_ID,
      layout: {
        'circle-sort-key': ['coalesce', ['get', 'sortKey'], 1],
      },
      paint: {
        'circle-radius': ['coalesce', ['get', 'circleRadius'], 8.5],
        'circle-color': [
          'case',
          ['boolean', ['get', 'isOwn'], false],
          FAMILY_MARKER_OWN_COLOR,
          FAMILY_MARKER_PEER_COLOR,
        ],
        'circle-stroke-width': 3,
        'circle-stroke-color': '#FFFFFF',
      },
    });
  }

  if (!map.getLayer(FAMILY_MARKER_LABEL_LAYER_ID)) {
    map.addLayer({
      id: FAMILY_MARKER_LABEL_LAYER_ID,
      type: 'symbol',
      source: FAMILY_MARKERS_SOURCE_ID,
      layout: {
        'icon-image': ['get', 'labelImageId'],
        'icon-anchor': 'center',
        'icon-offset': [
          'case',
          ['boolean', ['get', 'isCoLocated'], false],
          [
            'case',
            ['boolean', ['get', 'isOwn'], false],
            ['literal', [0, 25]],
            ['literal', [0, -25]],
          ],
          ['literal', [0, 24]],
        ],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['coalesce', ['get', 'sortKey'], 1],
      },
    });
  }
}

export function clearFamilyMarkerSource(map: MapLibreMap | null | undefined): void {
  if (!map) return;
  const source = map.getSource(FAMILY_MARKERS_SOURCE_ID) as
    | { setData: (data: GeoJsonFeatureCollection<GeoJsonPointGeometry>) => void }
    | undefined;
  source?.setData({ type: 'FeatureCollection', features: [] });
}
