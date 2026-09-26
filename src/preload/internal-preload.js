'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// This preload is attached to the WebContentsView that first loaded a
// bold:// URL (see tabManager.js). If that same view later navigates to
// an ordinary website, this script re-runs (Electron re-executes preload
// per top-level navigation) — the check below means window.boldInternal
// simply never gets exposed to non-bold: documents, regardless of what
// this file was originally attached for.
if (location.protocol === 'bold:') {
  contextBridge.exposeInMainWorld('boldInternal', {
    // Settings (Phase 17)
    getSettings: () => ipcRenderer.invoke('settings:get'),
    setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),

    // Ad blocking / filter lists
    updateFilterLists: () => ipcRenderer.invoke('adblock:updateLists'),

    // History / bookmarks
    getHistory: () => ipcRenderer.invoke('history:get'),
    clearHistory: () => ipcRenderer.invoke('history:clear'),
    getBookmarks: () => ipcRenderer.invoke('bookmarks:get'),
    removeBookmark: (url) => ipcRenderer.invoke('bookmarks:remove', url),

    // Permissions (Phase 14)
    getPermissions: () => ipcRenderer.invoke('permissions:get'),
    removePermission: (origin, permission) => ipcRenderer.invoke('permissions:remove', origin, permission),

    // Privacy / data
    clearBrowsingData: (options) => ipcRenderer.invoke('browsingData:clear', options),

    // Extensions
    getExtensions: () => ipcRenderer.invoke('extensions:list'),
    addUnpackedExtension: () => ipcRenderer.invoke('extensions:addUnpacked'),
    setExtensionEnabled: (extensionPath, enabled) => ipcRenderer.invoke('extensions:setEnabled', extensionPath, enabled),
    removeExtension: (extensionPath) => ipcRenderer.invoke('extensions:remove', extensionPath),
    openExtensionPopup: (extensionId) => ipcRenderer.invoke('extensions:openPopup', extensionId),

    // About
    getAppInfo: () => ipcRenderer.invoke('app:getInfo'),
  });
}
