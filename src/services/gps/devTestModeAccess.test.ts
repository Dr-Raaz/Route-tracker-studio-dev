import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isDevTestModeEnvironmentAllowed,
  parseDevTestQueryOverride,
  resolveDevTestModeActive,
} from './devTestModeAccess';

test('isDevTestModeEnvironmentAllowed permits simulator ONLY in Vite DEV mode and blocks production', () => {
  assert.equal(isDevTestModeEnvironmentAllowed(undefined), false);
  assert.equal(isDevTestModeEnvironmentAllowed({ DEV: false, PROD: true }), false);
  assert.equal(isDevTestModeEnvironmentAllowed({ DEV: false, PROD: false }), false);
  assert.equal(isDevTestModeEnvironmentAllowed({ DEV: true, PROD: true }), false);
  assert.equal(isDevTestModeEnvironmentAllowed({ DEV: true, PROD: false }), true);
  assert.equal(isDevTestModeEnvironmentAllowed({ DEV: true }), true);
});

test('resolveDevTestModeActive always returns false in production regardless of query, session, or env flags', () => {
  const prodEnvs = [
    undefined,
    { DEV: false, PROD: true, VITE_DEV_GPS_TEST_MODE: 'true' },
    { DEV: false, PROD: false, VITE_DEV_GPS_TEST_MODE: 'true' },
    { DEV: true, PROD: true, VITE_DEV_GPS_TEST_MODE: 'true' },
  ];

  for (const env of prodEnvs) {
    assert.equal(
      resolveDevTestModeActive({
        env,
        search: '?devGpsTest=1',
        sessionValue: 'true',
      }),
      false
    );
  }
});

test('resolveDevTestModeActive defaults to false in dev and activates via dev-only overrides', () => {
  const devEnv = { DEV: true, PROD: false };

  // Default in dev without explicit override stays on real GPS
  assert.equal(resolveDevTestModeActive({ env: devEnv, search: '', sessionValue: null }), false);

  // Query parameter overrides
  assert.equal(parseDevTestQueryOverride('?devGpsTest=1'), true);
  assert.equal(parseDevTestQueryOverride('?devGpsTest=true'), true);
  assert.equal(parseDevTestQueryOverride('?devGpsTest=0'), false);
  assert.equal(parseDevTestQueryOverride('?devGpsTest=false'), false);
  assert.equal(parseDevTestQueryOverride('?other=1'), null);

  assert.equal(
    resolveDevTestModeActive({ env: devEnv, search: '?devGpsTest=1', sessionValue: null }),
    true
  );
  assert.equal(
    resolveDevTestModeActive({
      env: { ...devEnv, VITE_DEV_GPS_TEST_MODE: 'true' },
      search: '?devGpsTest=0',
      sessionValue: 'true',
    }),
    false
  );

  // Session & env activation in dev
  assert.equal(
    resolveDevTestModeActive({ env: devEnv, search: '', sessionValue: 'true' }),
    true
  );
  assert.equal(
    resolveDevTestModeActive({
      env: { ...devEnv, VITE_DEV_GPS_TEST_MODE: 'true' },
      search: '',
      sessionValue: null,
    }),
    true
  );
});

test('User-facing UI removes Development GPS Test Mode settings and activation controls while preserving tagging', () => {
  const settingsSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/features/settings/SettingsScreen.tsx'),
    'utf8'
  );
  const liveTrackingSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/features/tracking/LiveTrackingScreen.tsx'),
    'utf8'
  );
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const historySource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/features/history/HistoryScreen.tsx'),
    'utf8'
  );

  assert.doesNotMatch(settingsSource, /Development GPS Test Mode/);
  assert.doesNotMatch(settingsSource, /Test Mode: ON|Test Mode: OFF/);
  assert.doesNotMatch(settingsSource, /devTestMode/);

  assert.doesNotMatch(liveTrackingSource, /Enable Development GPS Test Mode/);
  assert.doesNotMatch(liveTrackingSource, /onEnableDevTestMode/);

  assert.doesNotMatch(appSource, /settings\.devTestMode/);
  assert.doesNotMatch(appSource, /onEnableDevTestMode/);

  // Development Test Route identification remains preserved in History
  assert.match(historySource, /Development Test Route/);
});
