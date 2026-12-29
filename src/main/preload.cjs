// Preload for hidden/renderer windows (CJS: Electron preload scripts).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('oy', {
  on: (channel, fn) => ipcRenderer.on(channel, (_event, ...args) => fn(...args)),
  send: (channel, payload) => ipcRenderer.send(channel, payload),
  invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
});
