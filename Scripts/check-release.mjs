import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const required = [
  'server.js', 'package.json', 'render.yaml', 'capacitor.config.json',
  'public/index.html', 'public/runtime-config.js', 'public/manifest.webmanifest',
  'public/sw.js', 'public/icon.svg', 'public/icon-192.png', 'public/icon-512.png',
  'public/privacy.html', 'public/terms.html', 'src/native-bridge.js', 'RELEASE-STATUS.txt',
  'scripts/prepare-android.mjs', 'scripts/set-mobile-config.mjs',
  '.github/workflows/build-android.yml', 'ANDROID-APK-GUIDE.md', 'README.md'
];
const missing = required.filter(file => !fs.existsSync(path.join(root, file)));
if (missing.length) throw new Error(`Required release files are missing:\n${missing.join('\n')}`);

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const capacitor = JSON.parse(fs.readFileSync(path.join(root, 'capacitor.config.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public/manifest.webmanifest'), 'utf8'));
if (!pkg.scripts?.start?.includes('node server.js')) throw new Error('package.json must start the root server.js file.');
if (!pkg.dependencies?.ws || !pkg.dependencies?.esbuild || !pkg.devDependencies?.['@capacitor/android']) throw new Error('Required WebSocket, build or Android dependencies are missing.');
if (!capacitor.appId || capacitor.webDir !== 'public') throw new Error('Capacitor appId/webDir configuration is invalid.');
if (!manifest.icons?.some(icon => icon.src === '/icon-192.png') || !manifest.icons?.some(icon => icon.src === '/icon-512.png')) throw new Error('PWA icon declarations are incomplete.');

const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]);
const uniqueIds = new Set(ids);
const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
if (duplicates.length) throw new Error(`Duplicate HTML IDs: ${duplicates.join(', ')}`);
const idRefs = [...html.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map(match => match[1]);
const missingIds = [...new Set(idRefs.filter(id => !uniqueIds.has(id)))];
if (missingIds.length) throw new Error(`JavaScript refers to missing HTML IDs: ${missingIds.join(', ')}`);
if (!html.includes('runtime-config.js') || !html.includes('native-bridge.js')) throw new Error('Required runtime scripts are not loaded by the website.');

const pngDimensions = file => {
  const buffer = fs.readFileSync(path.join(root, file));
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) throw new Error(`${file} is not a valid PNG.`);
  return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
};
if (pngDimensions('public/icon-192.png').join('x') !== '192x192') throw new Error('PWA 192px icon has the wrong dimensions.');
if (pngDimensions('public/icon-512.png').join('x') !== '512x512') throw new Error('PWA 512px icon has the wrong dimensions.');

const render = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
if (!render.includes('startCommand: npm start') || !render.includes('healthCheckPath: /health')) throw new Error('Render configuration has the wrong start or health-check command.');
if (render.includes('node server/server.js')) throw new Error('Old incorrect server/server.js start path detected.');

console.log('SHARE ANYTHING release preflight passed.');
console.log(`- ${required.length} required project files found`);
console.log(`- ${uniqueIds.size} unique website control IDs checked`);
console.log('- PWA icons, manifest, Android config and Render root path checked');
console.log('- Private Android release signing key is intentionally not included');
