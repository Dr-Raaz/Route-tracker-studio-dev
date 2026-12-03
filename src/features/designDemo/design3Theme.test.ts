import test from 'node:test';
import assert from 'node:assert/strict';
import { design3BackgroundOptions, design3SurfaceOptions } from './design3Theme';

test('Design-3 exposes five distinct background tones', () => {
  assert.equal(design3BackgroundOptions.length, 5);
  assert.equal(new Set(design3BackgroundOptions.map((option) => option.id)).size, 5);
  assert.deepEqual(design3BackgroundOptions.map((option) => option.id), [
    'porcelain', 'oat', 'sage', 'stone', 'charcoal',
  ]);
});

test('Design-3 exposes five distinct foreground surface tones', () => {
  assert.equal(design3SurfaceOptions.length, 5);
  assert.equal(new Set(design3SurfaceOptions.map((option) => option.id)).size, 5);
  assert.deepEqual(design3SurfaceOptions.map((option) => option.id), [
    'ivory', 'mist', 'taupe', 'slate', 'graphite',
  ]);
});
