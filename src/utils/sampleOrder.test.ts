import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareChronologicalRecords,
  normalizeNativeSampleKey,
  toNativeSampleIdentity,
  type ChronologicalComparable,
} from './sampleOrder';

test('normalizeNativeSampleKey trims valid keys and ignores null/blank keys', () => {
  assert.equal(normalizeNativeSampleKey('  journey:s1:0  '), 'journey:s1:0');
  assert.equal(normalizeNativeSampleKey(''), null);
  assert.equal(normalizeNativeSampleKey('   '), null);
  assert.equal(normalizeNativeSampleKey(null), null);
  assert.equal(normalizeNativeSampleKey(undefined), null);
});

test('compareChronologicalRecords establishes a total order with native ordinal/id tie-breaking', () => {
  const initial: ChronologicalComparable = { timestamp: 1000, sequence: 0 };
  const sameTsOrd0: ChronologicalComparable = {
    timestamp: 1000,
    nativeSampleId: 10,
    nativeOrdinal: 0,
    sequence: 3,
  };
  const sameTsOrd2: ChronologicalComparable = {
    timestamp: 1000,
    nativeSampleId: 5,
    nativeOrdinal: 2,
    sequence: 1,
  };
  const sameTsNullOrdLowId: ChronologicalComparable = {
    timestamp: 1000,
    nativeSampleId: 2,
    nativeOrdinal: null,
    sequence: 4,
  };
  const sameTsNullOrdHighId: ChronologicalComparable = {
    timestamp: 1000,
    nativeSampleId: 9,
    nativeOrdinal: null,
    sequence: 2,
  };
  const laterTs: ChronologicalComparable = {
    timestamp: 2000,
    nativeSampleId: 1,
    nativeOrdinal: 0,
    sequence: 5,
  };

  const scrambled = [
    laterTs,
    sameTsNullOrdHighId,
    sameTsOrd2,
    sameTsNullOrdLowId,
    sameTsOrd0,
    initial,
  ];
  const sorted = [...scrambled].sort(compareChronologicalRecords);

  assert.deepEqual(sorted, [
    initial,
    sameTsOrd0,
    sameTsOrd2,
    sameTsNullOrdLowId,
    sameTsNullOrdHighId,
    laterTs,
  ]);
});

test('toNativeSampleIdentity maps persisted native identifiers accurately', () => {
  assert.deepEqual(
    toNativeSampleIdentity({ id: 42, ordinal: 7, sampleKey: 'journey:abc:7' }),
    { nativeSampleId: 42, nativeOrdinal: 7, nativeSampleKey: 'journey:abc:7' }
  );
});
