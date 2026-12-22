// Build a new version of Bipo and publish it to the local updates folder.
// The installed app picks it up on its next launch (or within 30 minutes) and offers to update.
//
//   npm run release                      -> 1.1.0 -> 1.1.1
//   npm run release -- minor             -> 1.1.0 -> 1.2.0
//   npm run release -- patch "Fixed X"   -> with a note shown on the update banner
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');
// Must match updater.js. Not AppData: tools with a private copy of AppData would hide it from Bipo.
const UPDATE_DIR = path.join(require('os').homedir(), 'Bipo Video Editor Updates');

const args = process.argv.slice(2);
const kind = ['major', 'minor', 'patch'].includes(args[0]) ? args.shift() : 'patch';
const notes = args.join(' ');

// 1. bump the version
const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
const [ma, mi, pa] = pkg.version.split('.').map(Number);
const version = kind === 'major' ? `${ma + 1}.0.0` : kind === 'minor' ? `${ma}.${mi + 1}.0` : `${ma}.${mi}.${pa + 1}`;
pkg.version = version;
fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n');
console.log(`\nBuilding Bipo ${version}...\n`);

// 2. build the installer
const build = spawnSync('npx electron-builder --win', { cwd: ROOT, stdio: 'inherit', shell: true });
if (build.status !== 0) {
  console.error('\nBuild failed. Version number left at', version, '- fix the error and run the release again.');
  process.exit(1);
}
const name = `Bipo Video Editor Setup ${version}.exe`;
const built = path.join(ROOT, 'dist', name);
if (!fs.existsSync(built)) { console.error('Installer not found:', built); process.exit(1); }

// 3. publish to the updates folder (keep only the newest installer there)
fs.mkdirSync(UPDATE_DIR, { recursive: true });
for (const f of fs.readdirSync(UPDATE_DIR)) {
  if (/^Bipo Video Editor Setup .*\.exe$/.test(f) && f !== name) fs.unlinkSync(path.join(UPDATE_DIR, f));
}
fs.copyFileSync(built, path.join(UPDATE_DIR, name));
fs.writeFileSync(path.join(UPDATE_DIR, 'latest.json'),
  JSON.stringify({ version, file: name, notes, released: new Date().toISOString() }, null, 2));

// 4. tidy older installers out of dist/
for (const f of fs.readdirSync(path.join(ROOT, 'dist'))) {
  if (/^Bipo Video Editor Setup .*\.exe(\.blockmap)?$/.test(f) && !f.startsWith(name)) fs.unlinkSync(path.join(ROOT, 'dist', f));
}

console.log(`\nReleased Bipo ${version}. Open Bipo and click "Restart & update" in the top bar.`);
