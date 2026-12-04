import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be a PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('official ChaTrack branding assets exist at expected locations and dimensions', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'public/branding/chatrack-square.jpg')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'public/branding/chatrack-horizontal.jpg')), true);
  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/branding/chatrack-emblem.png')), { width: 512, height: 512 });

  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/pwa-192x192.png')), { width: 192, height: 192 });
  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/pwa-512x512.png')), { width: 512, height: 512 });
  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/pwa-maskable-512x512.png')), { width: 512, height: 512 });
  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/apple-touch-icon.png')), { width: 180, height: 180 });
  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/favicon-32x32.png')), { width: 32, height: 32 });
  assert.deepEqual(readPngDimensions(path.join(ROOT, 'public/favicon-16x16.png')), { width: 16, height: 16 });
  assert.equal(fs.existsSync(path.join(ROOT, 'public/favicon.ico')), true);
});

test('web app manifest and index.html use ChaTrack metadata and icons', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/manifest.webmanifest'), 'utf8')) as {
    id: string;
    name: string;
    short_name: string;
    theme_color: string;
    background_color: string;
    icons: Array<{ src: string; sizes: string; purpose?: string }>;
  };

  assert.equal(manifest.id, '/');
  assert.match(manifest.name, /^ChaTrack/);
  assert.equal(manifest.short_name, 'ChaTrack');
  assert.equal(manifest.theme_color, '#0A172A');
  assert.equal(manifest.background_color, '#0A172A');

  const purposes = manifest.icons.map((icon) => `${icon.sizes}:${icon.purpose ?? 'any'}`);
  assert.ok(purposes.includes('192x192:any'));
  assert.ok(purposes.includes('512x512:any'));
  assert.ok(purposes.includes('512x512:maskable'));

  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(indexHtml, /<title>ChaTrack — Connect &amp; Track<\/title>/);
  assert.match(indexHtml, /href="\/manifest\.webmanifest"/);
  assert.match(indexHtml, /href="\/favicon\.ico"/);
  assert.match(indexHtml, /href="\/apple-touch-icon\.png"/);
  assert.doesNotMatch(indexHtml, /Wayline|Route Tracker/);
});

test('Capacitor and Android resources apply ChaTrack branding while preserving package ID com.wayline.gps', () => {
  const capacitorConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8')) as {
    appId: string;
    appName: string;
  };
  assert.equal(capacitorConfig.appId, 'com.wayline.gps');
  assert.equal(capacitorConfig.appName, 'ChaTrack');

  const stringsXml = fs.readFileSync(path.join(ROOT, 'android/app/src/main/res/values/strings.xml'), 'utf8');
  assert.match(stringsXml, /<string name="app_name">ChaTrack<\/string>/);
  assert.match(stringsXml, /<string name="title_activity_main">ChaTrack<\/string>/);
  assert.match(stringsXml, /<string name="package_name">com\.wayline\.gps<\/string>/);
  assert.match(stringsXml, /<string name="custom_url_scheme">com\.wayline\.gps<\/string>/);
  assert.doesNotMatch(stringsXml, /Wayline GPS/);

  const colorsXml = fs.readFileSync(path.join(ROOT, 'android/app/src/main/res/values/colors.xml'), 'utf8');
  assert.match(colorsXml, /#0A172A/i);

  assert.equal(
    fs.existsSync(path.join(ROOT, 'android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml')),
    false,
    'Legacy vector ic_launcher_foreground.xml must be removed so mipmap raster foregrounds load on API 26+'
  );

  const mipmapExpected: Array<[string, number, number]> = [
    ['mdpi', 108, 48],
    ['hdpi', 162, 72],
    ['xhdpi', 216, 96],
    ['xxhdpi', 324, 144],
    ['xxxhdpi', 432, 192],
  ];
  for (const [density, adaptivePx, legacyPx] of mipmapExpected) {
    const dir = path.join(ROOT, `android/app/src/main/res/mipmap-${density}`);
    assert.deepEqual(readPngDimensions(path.join(dir, 'ic_launcher_foreground.png')), { width: adaptivePx, height: adaptivePx });
    assert.deepEqual(readPngDimensions(path.join(dir, 'ic_launcher_background.png')), { width: adaptivePx, height: adaptivePx });
    assert.deepEqual(readPngDimensions(path.join(dir, 'ic_launcher.png')), { width: legacyPx, height: legacyPx });
    assert.deepEqual(readPngDimensions(path.join(dir, 'ic_launcher_round.png')), { width: legacyPx, height: legacyPx });
  }

  const splashPaths = [
    'drawable/splash.png',
    'drawable-port-mdpi/splash.png',
    'drawable-port-hdpi/splash.png',
    'drawable-port-xhdpi/splash.png',
    'drawable-port-xxhdpi/splash.png',
    'drawable-port-xxxhdpi/splash.png',
    'drawable-land-mdpi/splash.png',
    'drawable-land-hdpi/splash.png',
    'drawable-land-xhdpi/splash.png',
    'drawable-land-xxhdpi/splash.png',
    'drawable-land-xxxhdpi/splash.png',
  ];
  for (const relPath of splashPaths) {
    const dims = readPngDimensions(path.join(ROOT, 'android/app/src/main/res', relPath));
    assert.ok(dims.width > 0 && dims.height > 0, `${relPath} must have valid PNG dimensions`);
  }
});

test('user-facing UI branding uses ChaTrack instead of Wayline or Route Tracker', () => {
  const checkedFiles = [
    'src/components/NavShell.tsx',
    'src/features/profile/MyProfileScreen.tsx',
    'src/features/tracking/LiveTrackingScreen.tsx',
    'src/features/history/HistoryScreen.tsx',
    'src/features/friends/ConnectFriendsScreen.tsx',
  ];
  for (const relPath of checkedFiles) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.doesNotMatch(src, />Wayline<|aria-label="Wayline|Route Tracker|Wayline GPS/);
  }
});
