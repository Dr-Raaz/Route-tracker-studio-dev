import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveNativeGpsPermissionStatus } from './GpsProvider';

test('native GPS permission distinguishes precise location', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'granted', coarseLocation: 'granted' }), 'granted');
});

test('native GPS permission distinguishes approximate-only location', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'denied', coarseLocation: 'granted' }), 'approximate');
});

test('native GPS permission reports denied when both permissions are denied', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'denied', coarseLocation: 'denied' }), 'denied');
});

test('native GPS permission remains prompt when permission has not been requested', () => {
  assert.equal(resolveNativeGpsPermissionStatus({ location: 'prompt', coarseLocation: 'prompt' }), 'prompt');
});
