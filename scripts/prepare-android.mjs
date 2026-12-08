import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const androidDir = path.join(root, 'android');
const isWindows = process.platform === 'win32';
const npx = isWindows ? 'npx.cmd' : 'npx';

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: isWindows });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`);
}

if (!fs.existsSync(androidDir)) {
  run(npx, ['cap', 'add', 'android']);
}
run(npx, ['cap', 'sync', 'android']);

const variablesFile = path.join(androidDir, 'variables.gradle');
if (fs.existsSync(variablesFile)) {
  let variables = fs.readFileSync(variablesFile, 'utf8');
  const replacements = [
    ['minSdkVersion', 24],
    ['compileSdkVersion', 36],
    ['targetSdkVersion', 36]
  ];
  for (const [key, value] of replacements) {
    const expression = new RegExp(`(${key}\\s*=\\s*)\\d+`);
    if (expression.test(variables)) variables = variables.replace(expression, `$1${value}`);
  }
  fs.writeFileSync(variablesFile, variables);
} else {
  const appGradle = path.join(androidDir, 'app', 'build.gradle');
  if (!fs.existsSync(appGradle)) throw new Error('Could not locate the Android Gradle configuration.');
  let gradle = fs.readFileSync(appGradle, 'utf8');
  gradle = gradle.replace(/compileSdk(?:Version)?\s+\d+/, 'compileSdk 36');
  gradle = gradle.replace(/minSdk(?:Version)?\s+\d+/, 'minSdk 24');
  gradle = gradle.replace(/targetSdk(?:Version)?\s+\d+/, 'targetSdk 36');
  fs.writeFileSync(appGradle, gradle);
}

const appGradleFile = path.join(androidDir, 'app', 'build.gradle');
let appGradle = fs.readFileSync(appGradleFile, 'utf8');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionParts = String(packageJson.version || '3.0.0').split('.').map(value => Number.parseInt(value, 10) || 0);
const versionCode = (versionParts[0] * 1_000_000) + (versionParts[1] * 1_000) + versionParts[2];
appGradle = appGradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
appGradle = appGradle.replace(/versionName\s+['\"][^'\"]+['\"]/, `versionName \"${packageJson.version}\"`);
fs.writeFileSync(appGradleFile, appGradle);
const signingMarker = '// SHARE_ANYTHING_RELEASE_SIGNING';
if (!appGradle.includes(signingMarker)) {
  appGradle += `\n\n${signingMarker}\ndef saStorePath = System.getenv('SA_KEYSTORE_PATH')\ndef saStorePassword = System.getenv('SA_KEYSTORE_PASSWORD')\ndef saKeyAlias = System.getenv('SA_KEY_ALIAS')\ndef saKeyPassword = System.getenv('SA_KEY_PASSWORD')\ndef saSigningReady = [saStorePath, saStorePassword, saKeyAlias, saKeyPassword].every { it != null && !it.trim().isEmpty() }\n\nandroid {\n    signingConfigs {\n        shareAnythingRelease {\n            if (saSigningReady) {\n                storeFile file(saStorePath)\n                storePassword saStorePassword\n                keyAlias saKeyAlias\n                keyPassword saKeyPassword\n            }\n        }\n    }\n    buildTypes {\n        release {\n            if (saSigningReady) {\n                signingConfig signingConfigs.shareAnythingRelease\n            }\n        }\n    }\n}\n`;
  fs.writeFileSync(appGradleFile, appGradle);
}

function copyTree(source, destination) {
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}
copyTree(path.join(root, 'resources', 'android'), path.join(androidDir, 'app', 'src', 'main', 'res'));

const manifestFile = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
if (fs.existsSync(manifestFile)) {
  let manifest = fs.readFileSync(manifestFile, 'utf8');
  const permissions = [];
  if (!manifest.includes('android.permission.INTERNET')) permissions.push('<uses-permission android:name="android.permission.INTERNET" />');
  if (!manifest.includes('android.permission.ACCESS_NETWORK_STATE')) permissions.push('<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />');
  if (permissions.length) manifest = manifest.replace(/(<manifest[^>]*>)/, `$1\n    ${permissions.join('\n    ')}`);
  manifest = manifest.replace(/<application([^>]*?)>/, (match, attrs) => {
    let updated = attrs;
    if (!updated.includes('android:usesCleartextTraffic')) updated += ' android:usesCleartextTraffic="false"';
    if (!updated.includes('android:hardwareAccelerated')) updated += ' android:hardwareAccelerated="true"';
    return `<application${updated}>`;
  });
  fs.writeFileSync(manifestFile, manifest);
}
const stringsFile = path.join(androidDir, 'app', 'src', 'main', 'res', 'values', 'strings.xml');
if (fs.existsSync(stringsFile)) {
  let strings = fs.readFileSync(stringsFile, 'utf8');
  if (/<string name="app_name">[\s\S]*?<\/string>/.test(strings)) {
    strings = strings.replace(/<string name="app_name">[\s\S]*?<\/string>/, '<string name="app_name">SHARE ANYTHING</string>');
  }
  fs.writeFileSync(stringsFile, strings);
}

console.log(`Android project prepared: minSdk 24, targetSdk 36, app version ${packageJson.version}, app icon and release-signing hook installed.`);
