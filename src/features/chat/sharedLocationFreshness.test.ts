import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLocationFreshnessLabel,
  getLocationFreshnessRefreshDelayMs,
} from './sharedLocationFreshness';

const NOW = 1_800_000_000_000;

test('formatLocationFreshnessLabel formats thresholds safely across skew, live, stale, and invalid states', () => {
  assert.equal(formatLocationFreshnessLabel('not-a-date', NOW), 'Time unavailable');
  assert.equal(formatLocationFreshnessLabel('', NOW), 'Time unavailable');

  // Slight future timestamp clamped safely to 0s -> Updated just now
  assert.equal(formatLocationFreshnessLabel(new Date(NOW + 12_000).toISOString(), NOW), 'Updated just now');

  assert.equal(formatLocationFreshnessLabel(new Date(NOW - 0).toISOString(), NOW), 'Updated just now');
  assert.equal(formatLocationFreshnessLabel(new Date(NOW - 9_999).toISOString(), NOW), 'Updated just now');
  assert.equal(formatLocationFreshnessLabel(new Date(NOW - 10_000).toISOString(), NOW), 'Updated 10s ago');
  assert.equal(formatLocationFreshnessLabel(new Date(NOW - 19_999).toISOString(), NOW), 'Updated 19s ago');
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 20_000).toISOString(), NOW),
    'GPS signal lost · last seen 20s ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 59_000).toISOString(), NOW),
    'GPS signal lost · last seen 59s ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 60_000).toISOString(), NOW),
    'GPS signal lost · last seen 1m ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 45 * 60_000).toISOString(), NOW),
    'GPS signal lost · last seen 45m ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 3 * 3600_000).toISOString(), NOW),
    'GPS signal lost · last seen 3h ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 25_000).toISOString(), NOW, { isOffline: true }),
    'Offline · last seen 25s ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 25_000).toISOString(), NOW, { hasUploadError: true }),
    'Upload failed · last seen 25s ago'
  );
  assert.equal(
    formatLocationFreshnessLabel(new Date(NOW - 25_000).toISOString(), NOW, { hasFetchError: true }),
    'Connection issue · last seen 25s ago'
  );
});

test('getLocationFreshnessRefreshDelayMs schedules 1s updates under 60s and coarse updates afterwards', () => {
  assert.equal(getLocationFreshnessRefreshDelayMs('bad', NOW), null);

  const subSecondDelay = getLocationFreshnessRefreshDelayMs(new Date(NOW - 5_200).toISOString(), NOW);
  assert.equal(subSecondDelay, 800);

  const exactSecondDelay = getLocationFreshnessRefreshDelayMs(new Date(NOW - 15_000).toISOString(), NOW);
  assert.equal(exactSecondDelay, 1000);

  const minuteRangeDelay = getLocationFreshnessRefreshDelayMs(new Date(NOW - 125_000).toISOString(), NOW);
  assert.ok(minuteRangeDelay !== null && minuteRangeDelay >= 1000 && minuteRangeDelay <= 15_000);
});
