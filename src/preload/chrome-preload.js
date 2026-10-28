'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Preload for the toolbar/chrome renderer (renderer/index.html). Exposes
 * a narrow, explicit set of actions — no generic ipcRenderer passthrough,
 * per the "no arbitrary native API to web content" rule. This surface is
 * for the browser's OWN UI, not for visited-page content (see
 * tab-preload.js for that boundary, which stays empty).
 */
contextBridge.exposeInMainWorld('boldBrowser', {
  // Tab actions (creation resolves to { id }, or null if unavailable)
  newTab: (url) => ipcRenderer.invoke('tabs:new', url),
  closeTab: (id) => ipcRenderer.invoke('tabs:close', id),
  activateTab: (id) => ipcRenderer.invoke('tabs:activate', id),
  duplicateTab: (id) => ipcRenderer.invoke('tabs:duplicate', id),
  reopenClosedTab: () => ipcRenderer.invoke('tabs:reopenClosed'),
  setPinned: (id, pinned) => ipcRenderer.invoke('tabs:setPinned', id, pinned),
  setMuted: (id, muted) => ipcRenderer.invoke('tabs:setMuted', id, muted),

  // Navigation
  navigate: (id, url) => ipcRenderer.invoke('nav:navigate', id, url),
  goBack: (id) => ipcRenderer.invoke('nav:back', id),
  goForward: (id) => ipcRenderer.invoke('nav:forward', id),
  reload: (id) => ipcRenderer.invoke('nav:reload', id),
  stop: (id) => ipcRenderer.invoke('nav:stop', id),
  toggleDevTools: (id) => ipcRenderer.invoke('nav:toggleDevTools', id),

  // Windows (creation resolves to { id })
  newWindow: () => ipcRenderer.invoke('window:new'),
  newIncognitoWindow: () => ipcRenderer.invoke('window:newIncognito'),
  setPanelBottom: (bottom) => ipcRenderer.invoke('chrome:setPanelBottom', bottom),

  // Permission prompts (Phase 14)
  respondPermission: (id, decision, remember) => ipcRenderer.invoke('permission:respond', id, decision, remember),
  onPermissionRequest: (cb) => ipcRenderer.on('permission:request', (_e, req) => cb(req)),
  onPermissionCancelled: (cb) => ipcRenderer.on('permission:cancelled', (_e, id) => cb(id)),

  // AdBlock / Shields
  getAdBlockState: () => ipcRenderer.invoke('adblock:getState'),
  setAdBlockEnabled: (enabled) => ipcRenderer.invoke('adblock:setEnabled', enabled),
  setSiteAdBlockEnabled: (host, enabled) => ipcRenderer.invoke('adblock:setSiteEnabled', host, enabled),
  updateFilterLists: () => ipcRenderer.invoke('adblock:updateLists'),

  // History / bookmarks
  getHistory: () => ipcRenderer.invoke('history:get'),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  addBookmark: (url, title) => ipcRenderer.invoke('bookmarks:add', url, title),
  removeBookmark: (url) => ipcRenderer.invoke('bookmarks:remove', url),
  getBookmarks: () => ipcRenderer.invoke('bookmarks:get'),

  // Downloads
  getDownloads: () => ipcRenderer.invoke('downloads:get'),

  // Extensions (toolbar icon strip — full management lives at bold://extensions)
  getExtensions: () => ipcRenderer.invoke('extensions:list'),
  openExtensionPopup: (extensionId) => ipcRenderer.invoke('extensions:openPopup', extensionId),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),

  // Subscriptions (main -> renderer push updates)
  onFocusAddressBar: (cb) => ipcRenderer.on('focus-address-bar', () => cb()),
  onTabsUpdate: (cb) => ipcRenderer.on('tabs:update', (_e, state) => cb(state)),
  onDownloadUpdate: (cb) => ipcRenderer.on('downloads:update', (_e, record) => cb(record)),
  onSettingsUpdate: (cb) => ipcRenderer.on('settings:update', (_e, payload) => cb(payload)),
  onExtensionsUpdate: (cb) => ipcRenderer.on('extensions:update', () => cb()),
});
