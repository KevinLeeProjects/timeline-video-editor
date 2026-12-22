// Bipo self-updater (this-PC-only).
// `npm run release` drops a new installer + latest.json into UPDATE_DIR. The installed app
// checks that folder, tells the editor when a newer version is there, and on request runs
// the installer silently and reopens itself.
const { app } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');

// In your user folder (C:Users<you>Bipo Video Editor Updates), not in AppData: some tools
// (such as apps installed from the Microsoft Store) get a private copy of AppData, so files they
// put there would never reach Bipo. The old AppData folder is still checked too.
const UPDATE_DIR = process.env.BIPO_UPDATE_DIR || path.join(os.homedir(), 'Bipo Video Editor Updates');
const OLD_UPDATE_DIR = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Bipo Video Editor Updates');
const CHECK_EVERY_MS = 30 * 60 * 1000;

function newer(a, b) { // is version a newer than b?
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

function checkDir(dir) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
    const installer = path.join(dir, path.basename(info.file));
    if (!newer(info.version, app.getVersion()) || !fs.existsSync(installer)) return null;
    return { version: info.version, notes: info.notes || '', installer };
  } catch {
    return null; // no updates folder yet, or nothing published
  }
}

function check() { // newest update in either folder
  const found = [checkDir(UPDATE_DIR), process.env.BIPO_UPDATE_DIR ? null : checkDir(OLD_UPDATE_DIR)].filter(Boolean);
  return found.sort((a, b) => (newer(a.version, b.version) ? -1 : 1))[0] || null;
}

function start(getWindow) {
  const enabled = app.isPackaged; // running from source (`npm start`) never self-updates
  const notify = () => {
    if (!enabled) return;
    const u = check();
    const win = getWindow();
    if (u && win && !win.isDestroyed()) win.webContents.send('update-available', { version: u.version, notes: u.notes });
  };
  setInterval(notify, CHECK_EVERY_MS);
  return {
    notify,
    info: () => ({ current: app.getVersion(), canUpdate: enabled, available: enabled ? check() : null }),
    install() {
      const u = enabled && check();
      if (!u) return false;
      // /S = silent, --updated keeps settings, --force-run reopens Bipo once installed
      spawn(u.installer, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      setTimeout(() => app.quit(), 300);
      return true;
    },
  };
}

module.exports = { start, UPDATE_DIR, newer };
