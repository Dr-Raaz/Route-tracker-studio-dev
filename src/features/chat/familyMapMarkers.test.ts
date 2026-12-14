import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveLocation } from '../../services/locationSharing/locationSharingService';
import type { SmoothMarkerFrame } from '../../utils/markerMotion';
import {
  buildFamilyLabelImageId,
  buildFamilyMarkersGeoJson,
  clearFamilyMarkerSource,
  computeFamilyMarkersRenderKey,
  FAMILY_MARKER_CIRCLE_LAYER_ID,
  FAMILY_MARKER_HALO_LAYER_ID,
  FAMILY_MARKER_HEADING_LAYER_ID,
  FAMILY_MARKER_LABEL_LAYER_ID,
  FAMILY_MARKER_LAYER_IDS,
  FAMILY_MARKER_OWN_COLOR,
  FAMILY_MARKER_PEER_COLOR,
  FAMILY_MARKERS_SOURCE_ID,
  installFamilyMarkerLayers,
  reconcileFamilyMarkerSource,
  resolveFamilyMarkerDescriptors,
} from './familyMapMarkers';

function makeLocation(overrides: Partial<LiveLocation> & { userId: string }): LiveLocation {
  return {
    latitude: 37.7844,
    longitude: -122.405,
    accuracyMeters: 18,
    heading: null,
    speedMetersPerSecond: null,
    capturedAt: '2026-12-14T12:00:00.000Z',
    updatedAt: '2026-12-14T12:00:00.000Z',
    ...overrides,
  };
}

test('1 & 2. resolveFamilyMarkerDescriptors produces distinct geographically anchored descriptors for You and viewed Family member', () => {
  const descriptors = resolveFamilyMarkerDescriptors({
    currentUserId: 'user-you',
    peerUserId: 'user-maya',
    peerLabel: 'Maya',
    locations: [
      makeLocation({ userId: 'user-you', latitude: 37.7844, longitude: -122.405 }),
      makeLocation({ userId: 'user-maya', latitude: 37.8044, longitude: -122.435, heading: 90 }),
    ],
  });

  assert.equal(descriptors.length, 2);
  // Peer rendered below own
  assert.equal(descriptors[0].role, 'peer');
  assert.equal(descriptors[0].isOwn, false);
  assert.equal(descriptors[0].label, 'Maya');
  assert.equal(descriptors[0].latitude, 37.8044);
  assert.equal(descriptors[0].longitude, -122.435);
  assert.equal(descriptors[0].hasHeading, true);
  assert.equal(descriptors[0].headingDegrees, 90);
  assert.deepEqual(descriptors[0].labelOffset, [0, 24]);

  assert.equal(descriptors[1].role, 'own');
  assert.equal(descriptors[1].isOwn, true);
  assert.equal(descriptors[1].label, 'You');
  assert.equal(descriptors[1].latitude, 37.7844);
  assert.equal(descriptors[1].longitude, -122.405);
  assert.equal(descriptors[1].hasHeading, false);
  assert.notEqual(descriptors[0].labelImageId, descriptors[1].labelImageId);

  const geoJson = buildFamilyMarkersGeoJson(descriptors);
  assert.equal(geoJson.type, 'FeatureCollection');
  assert.equal(geoJson.features.length, 2);
  assert.deepEqual(geoJson.features[0].geometry.coordinates, [-122.435, 37.8044]);
  assert.deepEqual(geoJson.features[1].geometry.coordinates, [-122.405, 37.7844]);
  assert.equal(FAMILY_MARKER_OWN_COLOR, '#2563EB');
  assert.equal(FAMILY_MARKER_PEER_COLOR, '#10B981');
});

test('2b. co-located Family markers stay geographically exact while separating label offsets and circle radii', () => {
  const descriptors = resolveFamilyMarkerDescriptors({
    currentUserId: 'user-you',
    peerUserId: 'user-maya',
    peerLabel: 'Maya',
    locations: [
      makeLocation({ userId: 'user-you', latitude: 37.7844, longitude: -122.405 }),
      makeLocation({ userId: 'user-maya', latitude: 37.78442, longitude: -122.40502 }),
    ],
  });

  assert.equal(descriptors.length, 2);
  const peer = descriptors.find((d) => d.role === 'peer')!;
  const own = descriptors.find((d) => d.role === 'own')!;
  assert.equal(peer.latitude, 37.78442);
  assert.equal(own.latitude, 37.7844);
  assert.ok(peer.circleRadius > own.circleRadius);
  assert.notDeepEqual(peer.labelOffset, own.labelOffset);
});

test('3. individual coordinate and smooth frame updates update only the changed marker coordinates', () => {
  const baseLocations = [
    makeLocation({ userId: 'user-you', latitude: 37.7844, longitude: -122.405 }),
    makeLocation({ userId: 'user-maya', latitude: 37.8044, longitude: -122.435 }),
  ];
  const frames = new Map<string, SmoothMarkerFrame>([
    [
      'user-maya',
      {
        latitude: 37.806,
        longitude: -122.437,
        accuracyMeters: 15,
        headingDegrees: 42,
        hasHeading: true,
        isStationary: false,
        isAnimating: true,
        isStale: false,
      },
    ],
  ]);

  const updated = resolveFamilyMarkerDescriptors({
    currentUserId: 'user-you',
    peerUserId: 'user-maya',
    peerLabel: 'Maya',
    locations: baseLocations,
    frames,
  });

  const peer = updated.find((d) => d.role === 'peer')!;
  const own = updated.find((d) => d.role === 'own')!;
  assert.equal(peer.latitude, 37.806);
  assert.equal(peer.longitude, -122.437);
  assert.equal(peer.headingDegrees, 42);
  assert.equal(own.latitude, 37.7844);
  assert.equal(own.longitude, -122.405);
});

test('4. invalid, missing, or paused Family coordinates are suppressed cleanly without creating bogus markers', () => {
  const descriptors = resolveFamilyMarkerDescriptors({
    currentUserId: 'user-you',
    peerUserId: 'user-maya',
    peerLabel: 'Maya',
    locations: [
      makeLocation({ userId: 'user-you', latitude: Number.NaN, longitude: -122.405 }),
      makeLocation({ userId: 'user-maya', latitude: 95, longitude: -122.435 }),
    ],
  });
  assert.equal(descriptors.length, 0);

  const pausedDescriptors = resolveFamilyMarkerDescriptors({
    currentUserId: 'user-you',
    peerUserId: 'user-maya',
    peerLabel: 'Maya',
    isPeerPaused: true,
    locations: [
      makeLocation({ userId: 'user-you', latitude: 37.7844, longitude: -122.405 }),
      makeLocation({ userId: 'user-maya', latitude: 37.8044, longitude: -122.435 }),
    ],
  });
  assert.equal(pausedDescriptors.length, 1);
  assert.equal(pausedDescriptors[0].role, 'own');
});

test('8. switching viewed Family member ignores stale coordinates from previous peer and clears cleanly', () => {
  const staleSwitch = resolveFamilyMarkerDescriptors({
    currentUserId: 'user-you',
    peerUserId: 'user-leo',
    peerLabel: 'Leo',
    locations: [
      makeLocation({ userId: 'user-you', latitude: 37.7844, longitude: -122.405 }),
      // Stale location still carries old member ID
      makeLocation({ userId: 'user-maya', latitude: 37.8044, longitude: -122.435 }),
      makeLocation({ userId: 'user-leo', latitude: 40.7128, longitude: -74.006 }),
    ],
  });

  assert.equal(staleSwitch.length, 2);
  assert.equal(staleSwitch.some((d) => d.userId === 'user-maya'), false);
  const leo = staleSwitch.find((d) => d.userId === 'user-leo')!;
  assert.equal(leo.label, 'Leo');
  assert.equal(leo.latitude, 40.7128);
  assert.equal(leo.longitude, -74.006);

  // Dirty-check reconcile & clear
  let uploadedCount = 0;
  let lastPayload: unknown = null;
  const mockSource = {
    setData(data: unknown) {
      uploadedCount += 1;
      lastPayload = data;
    },
  };

  const r1 = reconcileFamilyMarkerSource({
    source: mockSource,
    previousRenderKey: 'empty',
    descriptors: staleSwitch,
  });
  assert.equal(r1.updated, true);
  assert.equal(uploadedCount, 1);

  const r2 = reconcileFamilyMarkerSource({
    source: mockSource,
    previousRenderKey: r1.nextRenderKey,
    descriptors: staleSwitch,
  });
  assert.equal(r2.updated, false);
  assert.equal(uploadedCount, 1);

  const rClear = reconcileFamilyMarkerSource({
    source: mockSource,
    previousRenderKey: r2.nextRenderKey,
    descriptors: [],
  });
  assert.equal(rClear.updated, true);
  assert.equal(rClear.nextRenderKey, 'empty');
  assert.deepEqual(lastPayload, { type: 'FeatureCollection', features: [] });
});

test('7. installFamilyMarkerLayers is idempotent across repeated invocations and clearFamilyMarkerSource resets GeoJSON safely', () => {
  const sources = new Map<string, unknown>();
  const layers = new Map<string, unknown>();
  const mockMap = {
    hasImage: () => true,
    addImage: () => undefined,
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, spec: unknown) => {
      assert.equal(sources.has(id), false, `Duplicate source ${id} added`);
      sources.set(id, {
        spec,
        setData: (data: unknown) => {
          sources.set(`${id}:lastData`, data);
        },
      });
    },
    getLayer: (id: string) => layers.get(id),
    addLayer: (spec: { id: string }) => {
      assert.equal(layers.has(spec.id), false, `Duplicate layer ${spec.id} added`);
      layers.set(spec.id, spec);
    },
  } as unknown as import('maplibre-gl').Map;

  installFamilyMarkerLayers(mockMap);
  installFamilyMarkerLayers(mockMap);

  assert.equal(sources.has(FAMILY_MARKERS_SOURCE_ID), true);
  assert.deepEqual(
    FAMILY_MARKER_LAYER_IDS,
    [
      FAMILY_MARKER_HALO_LAYER_ID,
      FAMILY_MARKER_HEADING_LAYER_ID,
      FAMILY_MARKER_CIRCLE_LAYER_ID,
      FAMILY_MARKER_LABEL_LAYER_ID,
    ]
  );
  for (const layerId of FAMILY_MARKER_LAYER_IDS) {
    assert.equal(layers.has(layerId), true);
  }

  clearFamilyMarkerSource(mockMap);
  assert.deepEqual(sources.get(`${FAMILY_MARKERS_SOURCE_ID}:lastData`), {
    type: 'FeatureCollection',
    features: [],
  });
  assert.notEqual(buildFamilyLabelImageId('peer', 'Maya'), buildFamilyLabelImageId('peer', 'Leo'));
  assert.equal(computeFamilyMarkersRenderKey([]), 'empty');
});
