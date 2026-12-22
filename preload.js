// Exposes a few desktop-only actions to the editor page.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bipoDesktop', {
  // export: Windows "Save As" dialog, then open / show the finished video
  chooseExportPath: (projectName) => ipcRenderer.invoke('choose-export-path', projectName),
  openExport: (jobId) => ipcRenderer.invoke('open-export', jobId),
  showExport: (jobId) => ipcRenderer.invoke('show-export', jobId),
  // updates
  updateInfo: () => ipcRenderer.invoke('update-info'),
  checkForUpdate: () => ipcRenderer.invoke('update-check'),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  onUpdateAvailable: (cb) => ipcRenderer.on('update-available', (_e, info) => cb(info)),
});
