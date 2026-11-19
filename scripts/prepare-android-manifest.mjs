import { readFile, writeFile } from 'node:fs/promises';

const manifestPath = 'android/app/src/main/AndroidManifest.xml';
let manifest = await readFile(manifestPath, 'utf8');

const permissions = [
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.ACCESS_FINE_LOCATION',
];

for (const permission of permissions) {
  const escaped = permission.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(`<uses-permission\\s+android:name=["']${escaped}["']\\s*/?>`);
  if (!matcher.test(manifest)) {
    const applicationTag = manifest.indexOf('<application');
    if (applicationTag === -1) {
      throw new Error('Could not find <application> in the generated Android manifest.');
    }
    manifest =
      manifest.slice(0, applicationTag) +
      `    <uses-permission android:name="${permission}" />\\n    ` +
      manifest.slice(applicationTag);
  }
}

await writeFile(manifestPath, manifest, 'utf8');
console.log('Android foreground location permissions are present.');
