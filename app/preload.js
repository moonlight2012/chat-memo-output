/**
 * 预加载脚本：向渲染层暴露最小必要的 API
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cm', {
  meta: () => ipcRenderer.invoke('meta'),
  list: (opts) => ipcRenderer.invoke('list', opts),
  detail: (key) => ipcRenderer.invoke('detail', key),
  refresh: () => ipcRenderer.invoke('refresh'),
  icons: () => ipcRenderer.invoke('icons'),
  attachment: (rel) => ipcRenderer.invoke('attachment', rel),
  exportData: (payload) => ipcRenderer.invoke('export', payload),
  saveAs: (payload) => ipcRenderer.invoke('save-as', payload),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  pageTitle: (p) => ipcRenderer.invoke('page-title', p),
  revealLibrary: () => ipcRenderer.invoke('reveal-library'),
  setTheme: (pref) => ipcRenderer.invoke('set-theme', pref),
  theme: () => ipcRenderer.invoke('theme'),
  version: () => ipcRenderer.invoke('app-version'),

  onLibraryChanged: (cb) => ipcRenderer.on('library-changed', (_e, payload) => cb(payload)),
  onLibraryError: (cb) => ipcRenderer.on('library-error', (_e, payload) => cb(payload)),
  onThemePref: (cb) => ipcRenderer.on('theme-pref', (_e, pref) => cb(pref)),
  onMenuExport: (cb) => ipcRenderer.on('menu-export', cb),
  onMenuRefresh: (cb) => ipcRenderer.on('menu-refresh', cb),

  platform: process.platform,
});
