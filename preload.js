const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tokenWidget', {
  refreshUsage: (options) => ipcRenderer.invoke('usage:refresh', options),
  getFingerprint: () => ipcRenderer.invoke('usage:fingerprint'),
  getTokenHistory: () => ipcRenderer.invoke('usage:tokens'),
  getInfo: () => ipcRenderer.invoke('app:info'),
  dragStart: () => ipcRenderer.send('window:drag-start'),
  dragMove: (pointerX) => ipcRenderer.send('window:drag-move', pointerX),
  dragEnd: (moved) => ipcRenderer.send('window:drag-end', Boolean(moved)),
  setInteractive: (interactive) => ipcRenderer.send('window:set-interactive', Boolean(interactive)),
  setPanel: (open) => ipcRenderer.send('window:set-panel', open),
  setCollapsed: (collapsed) => ipcRenderer.send('window:set-collapsed', Boolean(collapsed)),
  setWidth: (width) => ipcRenderer.send('window:set-width', width),
  resetPosition: () => ipcRenderer.send('window:reset-position'),
  getAutostart: () => ipcRenderer.invoke('app:get-autostart'),
  setAutostart: (enabled) => ipcRenderer.invoke('app:set-autostart', enabled),
  setTheme: (theme) => ipcRenderer.invoke('app:set-theme', theme),
  quit: () => ipcRenderer.send('app:quit')
});
