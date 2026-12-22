// Bipo Video Editor - desktop app (Electron main process)
const { app, BrowserWindow, ipcMain, shell, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

// For testing a second copy side by side: BIPO_USER_DATA points it at its own data folder.
if (process.env.BIPO_USER_DATA) app.setPath('userData', process.env.BIPO_USER_DATA);

// Keep media and exports in proper per-user folders (the app folder is read-only once installed).
process.env.BIPO_UPLOAD_DIR = path.join(app.getPath('userData'), 'media');
// Exports render here first, then move to wherever you chose in the Save dialog.
process.env.BIPO_EXPORT_DIR = path.join(app.getPath('temp'), 'Bipo Renders');

// Find FFmpeg: PATH first, then the usual install spots (shortcuts don't always get the latest PATH).
function findTool(name) {
  const ok = (cmd) => { try { return spawnSync(cmd, ['-version'], { windowsHide: true }).status === 0; } catch { return false; } };
  if (ok(name)) return name;
  const exe = name + '.exe';
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages'),
    'C:\\ffmpeg', 'C:\\Program Files\\ffmpeg', path.join(process.env.ProgramData || '', 'chocolatey', 'bin'),
    path.join(process.env.USERPROFILE || '', 'scoop', 'shims'),
  ];
  const search = (dir, depth) => {
    if (depth < 0 || !fs.existsSync(dir)) return null;
    const direct = path.join(dir, exe);
    if (fs.existsSync(direct)) return direct;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (depth === 4 && !/ffmpeg/i.test(e.name)) continue; // only dig into ffmpeg packages under WinGet
      const hit = search(path.join(dir, e.name), depth - 1);
      if (hit) return hit;
    }
    return null;
  };
  for (const r of roots) { const hit = search(r, r.includes('WinGet') ? 4 : 2); if (hit && ok(hit)) return hit; }
  return null;
}

let win;
let server;

async function createWindow() {
  const ffmpeg = findTool('ffmpeg');
  const ffprobe = findTool('ffprobe');
  if (!ffmpeg || !ffprobe) {
    dialog.showErrorBox('FFmpeg not found',
      'Bipo Video Editor needs FFmpeg to read and export videos.\n\n' +
      'Install it by opening PowerShell and running:\n    winget install Gyan.FFmpeg\n\nThen start Bipo again.');
    app.quit();
    return;
  }
  process.env.FFMPEG_PATH = ffmpeg;
  process.env.FFPROBE_PATH = ffprobe;

  server = require('./server');
  let port;
  // Fixed port so your open project (kept in the window's storage) survives restarts.
  try { port = await server.start(47815); } catch { port = await server.start(0); }

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1050,
    minHeight: 680,
    backgroundColor: '#0f1115',
    title: 'Bipo Video Editor',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  win.loadURL(`http://127.0.0.1:${port}/`);

  // Links to the web open in the real browser, never inside the editor.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(`http://127.0.0.1:${port}`)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(`http://127.0.0.1:${port}`)) e.preventDefault(); });

  // DevTools on F12 / Ctrl+Shift+I, reload on Ctrl+R
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) win.webContents.toggleDevTools();
    if (input.control && input.key.toLowerCase() === 'r') win.webContents.reload();
  });
}

// ---- export: ask where to save (remembers the last folder you picked)
const SETTINGS = path.join(app.getPath('userData'), 'settings.json');
const readSettings = () => { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { return {}; } };
const writeSettings = (s) => { try { fs.writeFileSync(SETTINGS, JSON.stringify({ ...readSettings(), ...s }, null, 2)); } catch {} };

ipcMain.handle('choose-export-path', async (_e, projectName) => {
  const name = (String(projectName || '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim() || 'My video').slice(0, 100);
  let dir = readSettings().lastExportDir;
  if (!dir || !fs.existsSync(dir)) dir = app.getPath('videos');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export video',
    buttonLabel: 'Export',
    defaultPath: path.join(dir, name + '.mp4'),
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (canceled || !filePath) return null;
  const dest = /\.mp4$/i.test(filePath) ? filePath : filePath + '.mp4';
  writeSettings({ lastExportDir: path.dirname(dest) });
  return { token: server.allowOutput(dest), path: dest };
});
// Only videos this app just exported can be opened or shown from the page.
ipcMain.handle('open-export', (_e, jobId) => { const p = server && server.getJobPath(jobId); return p ? shell.openPath(p) : null; });
ipcMain.handle('show-export', (_e, jobId) => { const p = server && server.getJobPath(jobId); if (p) shell.showItemInFolder(p); });

// ---- self-update (see updater.js)
const updater = require('./updater').start(() => win);
ipcMain.handle('update-info', () => updater.info());
ipcMain.handle('update-check', () => { updater.notify(); return updater.info(); });
ipcMain.handle('update-install', () => {
  if (server) server.stopAll();
  return updater.install();
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    await createWindow();
    if (win) win.webContents.once('did-finish-load', () => setTimeout(updater.notify, 1500));
  });
  app.on('window-all-closed', () => { if (server) server.stopAll(); app.quit(); });
}
