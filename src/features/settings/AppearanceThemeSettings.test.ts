import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, type AppSettings } from '../../types/settings';
import { IndexedDbService } from '../../services/storage/IndexedDbService';
import {
  THEME_SNAPSHOT_STORAGE_KEY,
  applyThemeSettingsToDocument,
  normalizeAppSettings,
  readSyncThemeSnapshot,
  writeSyncThemeSnapshot,
} from '../../services/theme/themePersistence';
import { resolve3DThemeTokens } from '../../services/theme/themeTokens';
import type { Journey } from '../../types/journey';

let dbSeq = 0;
const nextDb = () => `wayline-theme-test-${Date.now()}-${++dbSeq}`;

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function createMockRootDocument() {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const vars = new Map<string, string>();

  const root = {
    classList: {
      toggle(name: string, force?: boolean) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name: string) {
        return classes.has(name);
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    style: {
      setProperty(prop: string, value: string) {
        vars.set(prop, value);
      },
      removeProperty(prop: string) {
        vars.delete(prop);
      },
      getPropertyValue(prop: string) {
        return vars.get(prop) ?? '';
      },
    },
  };

  return { root, classes, attrs, vars };
}

test('DEFAULT_SETTINGS sets Liquid Glass as the default theme system', () => {
  assert.equal(DEFAULT_SETTINGS.visualTheme, 'liquid-glass');
  assert.equal(DEFAULT_SETTINGS.design3Background, 'porcelain');
  assert.equal(DEFAULT_SETTINGS.design3Surface, 'ivory');
});

test('IndexedDbService migrates legacy settings cleanly to Liquid Glass without losing preferences or journeys', async () => {
  const dbName = nextDb();

  // Seed legacy settings missing visualTheme/design3 fields plus a real journey
  const firstInstance = new IndexedDbService(dbName);
  const legacyPayload = {
    theme: 'dark',
    unit: 'mi',
    devTestMode: true,
    muteNotificationSounds: true,
  } as unknown as AppSettings;
  await firstInstance.saveSettings(legacyPayload);

  const savedJourney: Journey = {
    id: 'journey-legacy-1',
    name: 'Morning Run',
    createdAt: 1_760_000_000_000,
    startedAt: 1_760_000_000_000,
    endedAt: 1_760_000_060_000,
    durationMs: 60_000,
    distanceMeters: 420,
    averageSpeedMps: 7,
    maxSpeedMps: 8,
    sampleCount: 1,
    filteredPointCount: 1,
    startLocation: { latitude: 37.8, longitude: -122.4 },
    endLocation: { latitude: 37.803, longitude: -122.402 },
    status: 'completed',
    source: 'gps',
    providerKind: 'browser-geolocation',
    previewCoordinates: [
      [-122.4, 37.8],
      [-122.402, 37.803],
    ],
    rawSamples: [
      {
        latitude: 37.8,
        longitude: -122.4,
        timestamp: 1_760_000_000_000,
        accuracy: 5,
        altitude: null,
        speed: 7,
        heading: 0,
      },
    ],
  };
  await firstInstance.saveCompleteJourney(savedJourney);

  // Reopen with fresh instance simulating page reload
  const secondInstance = new IndexedDbService(dbName);
  const loadedSettings = await secondInstance.loadSettings();
  const loadedJourneys = await secondInstance.listJourneys();

  assert.equal(loadedSettings.theme, 'dark');
  assert.equal(loadedSettings.unit, 'mi');
  assert.equal(loadedSettings.devTestMode, true);
  assert.equal(loadedSettings.muteNotificationSounds, true);
  assert.equal(loadedSettings.visualTheme, 'liquid-glass');
  assert.equal(loadedSettings.design3Background, 'porcelain');
  assert.equal(loadedSettings.design3Surface, 'ivory');
  assert.equal(loadedSettings.groupRideVoiceAnnouncementsEnabled, false);
  assert.equal(loadedSettings.groupRideVoiceAlertAnnouncementsEnabled, true);
  assert.equal(loadedSettings.groupRideVoiceStatusAnnouncementsEnabled, true);

  assert.equal(loadedJourneys.length, 1);
  assert.equal(loadedJourneys[0]?.id, 'journey-legacy-1');
  assert.equal(loadedJourneys[0]?.name, 'Morning Run');
});

test('Group Ride voice announcement settings default safely and persist across IndexedDB reload', async () => {
  const dbName = nextDb();
  const writer = new IndexedDbService(dbName);

  const defaults = await writer.loadSettings();
  assert.equal(defaults.groupRideVoiceAnnouncementsEnabled, false);
  assert.equal(defaults.groupRideVoiceAlertAnnouncementsEnabled, true);
  assert.equal(defaults.groupRideVoiceStatusAnnouncementsEnabled, true);

  await writer.saveSettings({
    ...defaults,
    groupRideVoiceAnnouncementsEnabled: true,
    groupRideVoiceAlertAnnouncementsEnabled: true,
    groupRideVoiceStatusAnnouncementsEnabled: false,
  });

  const reader = new IndexedDbService(dbName);
  const reloaded = await reader.loadSettings();
  assert.equal(reloaded.groupRideVoiceAnnouncementsEnabled, true);
  assert.equal(reloaded.groupRideVoiceAlertAnnouncementsEnabled, true);
  assert.equal(reloaded.groupRideVoiceStatusAnnouncementsEnabled, false);
});

test('3D Theme settings persist across IndexedDB reload and preserve Light/Dark map mode when switching systems', async () => {
  const dbName = nextDb();
  const writer = new IndexedDbService(dbName);

  const selected3d: AppSettings = {
    ...DEFAULT_SETTINGS,
    theme: 'dark',
    visualTheme: '3d',
    design3Background: 'sage',
    design3Surface: 'graphite',
  };
  await writer.saveSettings(selected3d);

  const reader = new IndexedDbService(dbName);
  const reloaded = await reader.loadSettings();
  assert.equal(reloaded.visualTheme, '3d');
  assert.equal(reloaded.design3Background, 'sage');
  assert.equal(reloaded.design3Surface, 'graphite');
  assert.equal(reloaded.theme, 'dark');

  // Switch back to Liquid Glass while preserving 3D palette choices & dark map preference
  const backToGlass: AppSettings = {
    ...reloaded,
    visualTheme: 'liquid-glass',
  };
  await reader.saveSettings(backToGlass);

  const verifier = new IndexedDbService(dbName);
  const reloadedGlass = await verifier.loadSettings();
  assert.equal(reloadedGlass.visualTheme, 'liquid-glass');
  assert.equal(reloadedGlass.theme, 'dark');
  assert.equal(reloadedGlass.design3Background, 'sage');
  assert.equal(reloadedGlass.design3Surface, 'graphite');
});

test('normalizeAppSettings and sync snapshot helpers sanitize invalid values gracefully', () => {
  const normalized = normalizeAppSettings({
    theme: 'dark',
    visualTheme: '3d',
    design3Background: 'not-a-tone' as AppSettings['design3Background'],
    design3Surface: 'slate',
    unit: 'mi',
  });

  assert.equal(normalized.theme, 'dark');
  assert.equal(normalized.visualTheme, '3d');
  assert.equal(normalized.design3Background, 'porcelain');
  assert.equal(normalized.design3Surface, 'slate');
  assert.equal(normalized.unit, 'mi');

  const storage = makeMemoryStorage();
  writeSyncThemeSnapshot(normalized, storage);
  const snap = readSyncThemeSnapshot(storage);
  assert.deepEqual(snap, {
    theme: 'dark',
    visualTheme: '3d',
    design3Background: 'porcelain',
    design3Surface: 'slate',
  });

  // Corrupt JSON does not throw and falls back cleanly
  storage.setItem(THEME_SNAPSHOT_STORAGE_KEY, '{corrupt');
  assert.equal(readSyncThemeSnapshot(storage), null);
});

test('applyThemeSettingsToDocument sets and removes 3D attributes & CSS variables cleanly', () => {
  const { root, attrs, classes, vars } = createMockRootDocument();
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { documentElement: root };

  try {
    applyThemeSettingsToDocument({
      theme: 'dark',
      visualTheme: '3d',
      design3Background: 'charcoal',
      design3Surface: 'slate',
    });

    assert.equal(classes.has('dark'), true);
    assert.equal(attrs.get('data-theme-system'), '3d');
    assert.equal(attrs.get('data-design3-background'), 'charcoal');
    assert.equal(attrs.get('data-design3-surface'), 'slate');

    const expected = resolve3DThemeTokens('charcoal', 'slate');
    assert.equal(vars.get('--w3d-bg'), expected.backgroundHex);
    assert.equal(vars.get('--w3d-surface'), expected.surfaceHex);
    assert.equal(vars.get('--w3d-text'), expected.primaryTextHex);

    // Switching back to Liquid Glass removes all 3D attributes & CSS vars while keeping dark mode
    applyThemeSettingsToDocument({
      theme: 'dark',
      visualTheme: 'liquid-glass',
      design3Background: 'charcoal',
      design3Surface: 'slate',
    });

    assert.equal(classes.has('dark'), true);
    assert.equal(attrs.get('data-theme-system'), 'liquid-glass');
    assert.equal(attrs.has('data-design3-background'), false);
    assert.equal(attrs.has('data-design3-surface'), false);
    assert.equal(vars.size, 0);
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  }
});

test('3D stylesheet rules are strictly scoped under [data-theme-system="3d"]', () => {
  const cssPath = path.resolve(process.cwd(), 'src/styles/theme-3d.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  const strippedComments = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@media[^{]+\{/g, '');

  const selectorRegex = /([^{};]+)\{/g;
  const selectors: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = selectorRegex.exec(strippedComments)) !== null) {
    const header = match[1].replace(/^\s*\}/, '').trim();
    if (header) selectors.push(header);
  }

  assert.ok(selectors.length > 20, 'Expected theme-3d.css to contain 3D theme style rules');
  for (const selectorList of selectors) {
    const topLevelOnly = selectorList.replace(/:(?:is|not|where|has)\([^)]*\)/g, '');
    for (const single of topLevelOnly.split(',')) {
      const trimmed = single.trim();
      if (!trimmed) continue;
      assert.ok(
        trimmed.includes('[data-theme-system="3d"]'),
        `Unscoped selector detected in theme-3d.css: "${trimmed}"`
      );
    }
  }
});
