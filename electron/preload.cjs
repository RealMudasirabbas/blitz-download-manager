// Exposes the few desktop-only features the web UI can use. Absent in the browser version.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('blitz', {
  desktop: true,
  pickFolder: (current) => ipcRenderer.invoke('pick-folder', current),
  openProgress: (id) => ipcRenderer.send('open-progress', id),
  resizeProgress: (size) => ipcRenderer.send('resize-progress', size),
  hideProgress: () => ipcRenderer.send('hide-progress'),
});
