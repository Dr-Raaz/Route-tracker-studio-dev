import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeOverlappingMarkerOffsets,
  hasSharedMarkerCoordinateChanged,
  hasSharedMarkerOffsetChanged,
  computeSharedMapBounds,
  decideSharedMapAutoFit,
} from './sharedLocationMapHelpers';

test('computeSharedMapBounds handles single, separated, and co-located coordinates safely', () => {
  assert.deepEqual(computeSharedMapBounds([]), { kind: 'none' });

  assert.deepEqual(
    computeSharedMapBounds([{ latitude: 59.9139, longitude: 10.7522 }]),
    { kind: 'single', center: [10.7522, 59.9139], zoom: 15 }
  );

  // Co-located / identical points must collapse to single center zoom instead of zero-span fitBounds
  assert.deepEqual(
    computeSharedMapBounds([
      { latitude: 59.9139, longitude: 10.7522 },
      { latitude: 59.913901, longitude: 10.752201 },
    ]),
    { kind: 'single', center: [10.7522005, 59.9139005], zoom: 15 }
  );

  // Distinct points produce bounded box
  assert.deepEqual(
    computeSharedMapBounds([
      { latitude: 59.91, longitude: 10.74 },
      { latitude: 59.93, longitude: 10.78 },
    ]),
    {
      kind: 'bounds',
      bounds: [
        [10.74, 59.91],
        [10.78, 59.93],
      ],
    }
  );
});

test('decideSharedMapAutoFit re-fits when second participant arrives unless user interacted manually', () => {
  const firstFit = decideSharedMapAutoFit({
    previousFittedCount: 0,
    locations: [{ latitude: 59.91, longitude: 10.74 }],
    userInteracted: false,
  });
  assert.equal(firstFit.nextFittedCount, 1);
  assert.equal(firstFit.decision.kind, 'single');

  // Same 1 location update -> do not fight user camera
  const repeatOne = decideSharedMapAutoFit({
    previousFittedCount: firstFit.nextFittedCount,
    locations: [{ latitude: 59.911, longitude: 10.741 }],
    userInteracted: false,
  });
  assert.equal(repeatOne.decision.kind, 'none');

  // Second participant arrives -> re-fit to include both
  const secondFit = decideSharedMapAutoFit({
    previousFittedCount: firstFit.nextFittedCount,
    locations: [
      { latitude: 59.911, longitude: 10.741 },
      { latitude: 59.94, longitude: 10.79 },
    ],
    userInteracted: false,
  });
  assert.equal(secondFit.nextFittedCount, 2);
  assert.equal(secondFit.decision.kind, 'bounds');

  // If user already manually dragged/zoomed, auto-fit does not override
  const manualOverride = decideSharedMapAutoFit({
    previousFittedCount: 1,
    locations: [
      { latitude: 59.911, longitude: 10.741 },
      { latitude: 59.94, longitude: 10.79 },
    ],
    userInteracted: true,
  });
  assert.equal(manualOverride.decision.kind, 'none');
});

test('computeOverlappingMarkerOffsets separates pins horizontally only when co-located under 15 meters', () => {
  assert.deepEqual(
    computeOverlappingMarkerOffsets(
      { latitude: 59.9139, longitude: 10.7522 },
      { latitude: 59.9139, longitude: 10.7522 }
    ),
    { own: [-22, 0], peer: [22, 0] }
  );

  assert.deepEqual(
    computeOverlappingMarkerOffsets(
      { latitude: 59.9139, longitude: 10.7522 },
      { latitude: 59.915, longitude: 10.754 }
    ),
    { own: [0, 0], peer: [0, 0] }
  );
});

test('hasSharedMarkerCoordinateChanged skips equal values and detects coordinate changes', () => {
  const previous = { latitude: 59.91, longitude: 10.74 };
  assert.equal(hasSharedMarkerCoordinateChanged(previous, { ...previous }), false);
  assert.equal(hasSharedMarkerCoordinateChanged(previous, { latitude: 59.92, longitude: 10.74 }), true);
  assert.equal(hasSharedMarkerCoordinateChanged(previous, { latitude: 59.91, longitude: 10.75 }), true);
  assert.equal(hasSharedMarkerCoordinateChanged(undefined, undefined), false);
  assert.equal(hasSharedMarkerCoordinateChanged(undefined, previous), true);
  assert.equal(hasSharedMarkerCoordinateChanged(previous, undefined), true);
});

test('hasSharedMarkerOffsetChanged skips unchanged offsets and detects either axis changing', () => {
  assert.equal(hasSharedMarkerOffsetChanged({ x: -22, y: 0 }, [-22, 0]), false);
  assert.equal(hasSharedMarkerOffsetChanged({ x: -22, y: 0 }, [22, 0]), true);
  assert.equal(hasSharedMarkerOffsetChanged({ x: 0, y: 0 }, [0, 4]), true);
});
