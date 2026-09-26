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

// Sandboxed, isolated preload: fetch only the fixed YouTube protection script.
// No Electron/IPC capability is exposed to the page. A synchronous settings
// check and webFrame execution install hooks before the first inline script.
{
  const { ipcRenderer, webFrame } = require('electron');
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(location.hostname)) {
    let cssKey = null;
    function refreshYouTubeProtection() {
      try {
        const config = ipcRenderer.sendSync('youtube:getProtection');
        if (cssKey) { webFrame.removeInsertedCSS(cssKey); cssKey = null; }
        if (config?.enabled) {
          webFrame.executeJavaScript(config.script).catch((error) => console.warn('[BoldAdSkip]', error.message));
          if (config.css) cssKey = webFrame.insertCSS(config.css, { cssOrigin: 'user' });
        } else {
          webFrame.executeJavaScript('window.__boldYouTubeProtection?.setEnabled(false);').catch(() => {});
        }
      } catch (error) { console.warn('[BoldAdSkip] preload:', error.message); }
    }
    ipcRenderer.on('youtube:refreshProtection', refreshYouTubeProtection);
    refreshYouTubeProtection();
  }
}
