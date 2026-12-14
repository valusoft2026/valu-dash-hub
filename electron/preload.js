'use strict';
// Bridge between the connect screen / panel and the desktop app.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('valuApp', {
  platform: process.platform,
  getHub: () => ipcRenderer.invoke('hub:get'),
  testHub: (address) => ipcRenderer.invoke('hub:test', address),
  setHub: (address) => ipcRenderer.invoke('hub:set', address),
  changeHub: () => ipcRenderer.invoke('hub:change'),
  setExternal: (url) => ipcRenderer.invoke('hub:external', url),
  demo: () => ipcRenderer.invoke('hub:demo'),
  runLocal: () => ipcRenderer.invoke('hub:local'),
  aiStatus: () => ipcRenderer.invoke('ai:status'),
  aiSetup: (model) => ipcRenderer.invoke('ai:setup', model)
});
