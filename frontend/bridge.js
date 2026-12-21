'use strict';

(() => {
  if (window !== window.top) {
    window.boldInternal = window.parent.boldInternal;
    return;
  }

  const { core, event } = window.__TAURI__;
  const invoke = (action, args = {}) => core.invoke('browser', { action, args });
  const report = (error) => {
    window.dispatchEvent(new CustomEvent('bold-error', { detail: String(error) }));
  };
  const run = (action, args) => invoke(action, args).catch(report);
  const outcome = (action, args) => invoke(action, args).catch((error) => ({ ok: false, error: String(error) }));
  const listen = (name, handler) => event.listen(name, ({ payload }) => handler(payload)).catch(report);

  const settings = {
    getSettings: () => invoke('settings:get'),
    setSetting: (key, value) => outcome('settings:set', { key, value }),
    updateFilterLists: () => outcome('adblock:update'),
    getHistory: () => invoke('history:get'),
    clearHistory: () => run('history:clear'),
    getBookmarks: () => invoke('bookmarks:get'),
    removeBookmark: (url) => run('bookmarks:remove', { url }),
    getDownloads: () => invoke('downloads:get'),
    getPermissions: () => invoke('permissions:get'),
    removePermission: (origin, permission) => run('permissions:remove', { origin, permission }),
    clearBrowsingData: (options) => outcome('data:clear', options),
    getExtensions: () => invoke('extensions:list'),
    addUnpackedExtension: () => outcome('extensions:add'),
    setExtensionEnabled: (id, enabled) => run('extensions:enable', { id, enabled }),
    removeExtension: (id) => run('extensions:remove', { id }),
    openExtensionPopup: (id) => run('extensions:popup', { id }),
    open: (url) => run('tabs:new', { url }),
    getAppInfo: () => invoke('app:info'),
    onDownloadUpdate: (handler) => listen('download-update', handler),
  };

  window.boldInternal = Object.freeze(settings);
  window.boldBrowser = Object.freeze({
    ...settings,
    tabs: () => invoke('tabs:get'),
    newTab: (url) => run('tabs:new', { url }),
    closeTab: (id) => run('tabs:close', { id }),
    activateTab: (id) => run('tabs:activate', { id }),
    duplicateTab: (id) => run('tabs:duplicate', { id }),
    reopenClosedTab: () => run('tabs:reopen'),
    setPinned: (id, enabled) => run('tabs:pin', { id, enabled }),
    setMuted: (id, enabled) => run('tabs:mute', { id, enabled }),
    navigate: (id, url) => run('nav:navigate', { id, url }),
    goBack: (id) => run('nav:back', { id }),
    goForward: (id) => run('nav:forward', { id }),
    reload: (id) => run('nav:reload', { id }),
    stop: (id) => run('nav:stop', { id }),
    toggleDevTools: (id) => run('nav:devtools', { id }),
    newWindow: () => run('window:new'),
    newIncognitoWindow: () => run('window:private'),
    setPanelBottom: (bottom) => run('chrome:panel', { bottom }),
    respondPermission: (id, decision, remember) => run('permissions:respond', { id, decision, remember }),
    getAdBlockState: () => invoke('adblock:state'),
    setSiteAdBlockEnabled: (host, enabled) => run('adblock:site', { host, enabled }),
    addBookmark: (url, title) => run('bookmarks:add', { url, title }),
    onFocusAddressBar: (handler) => listen('focus-address-bar', handler),
    onTabsUpdate: (handler) => listen('tabs-update', handler),
    onPermissionRequest: (handler) => listen('permission-request', handler),
    onPermissionCancelled: (handler) => listen('permission-cancelled', handler),
    onSettingsUpdate: (handler) => listen('settings-update', handler),
    onExtensionsUpdate: (handler) => listen('extensions-update', handler),
    onError: (handler) => listen('browser-error', handler),
  });
})();
