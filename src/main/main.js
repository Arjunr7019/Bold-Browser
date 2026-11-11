'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, session, dialog } = require('electron');

const { TabManager, DEFAULT_NEW_TAB_URL } = require('./tabManager');
const { getNormalProfile, createIncognitoProfile, loadProfileSettings } = require('./profile');
const { validateSetting, settingOrDefault } = require('./settings');
const { SessionPersistence } = require('./sessionPersistence');
const { CompatibleEngine } = require('./adblock/compatibleEngine');
const { CosmeticFilterEngine } = require('./adblock/cosmeticEngine');
const braveEngine = require('./adblock/braveEngine');
const { FilterListManager, basicValidate, UPDATE_INTERVAL_MS } = require('./adblock/filterListManager');
const { attachAdBlockToSession } = require('./adblock/sessionBridge');
const { attachDownloadsToSession } = require('./downloads');
const { attachPermissionsToSession } = require('./permissions');
const { PermissionPrompts } = require('./permissionPrompts');
const { registerBoldScheme, registerBoldProtocolHandlerForSession } = require('./internalPages');
const { popupUrlFor } = require('./extensions');
const { registerYouTubeProtection } = require('./sitescripts/youtubeProtection');
const { registerFacebookProtection } = require('./sitescripts/facebookAdSkip');

const RESOURCES_DIR = path.join(__dirname, '..', '..', 'resources');

function chromeBackground(theme) {
  return theme === 'dark' ? '#1e1f22' : '#f2f2f4';
}

// protocol.registerSchemesAsPrivileged MUST run before app is ready —
// this has to happen at module load time, not inside whenReady().
registerBoldScheme();

// Windows keyed by BrowserWindow id, each with its own TabManager +
// profile + adblock/cosmetic engines.
const windows = new Map(); // winId -> { win, tabManager, profile, adblock, cosmetic, incognito }
const downloadsByWindow = new Map(); // winId -> record[]
let sessionPersistence = null;
function getSessionPersistence() {
  if (!sessionPersistence) {
    sessionPersistence = new SessionPersistence(path.join(app.getPath('userData'), 'profiles', 'default', 'session.json'));
  }
  return sessionPersistence;
}
app.on('before-quit', () => sessionPersistence?.beginQuit());
const permissionPrompts = new PermissionPrompts((contents) => {
  // Detached background views are still owned by their TabManager.
  for (const entry of windows.values()) {
    if ([...entry.tabManager.tabs.values()].some(tab => tab.view.webContents === contents)) return entry.win;
  }
  const owner = BrowserWindow.fromWebContents(contents);
  return windows.get(owner?.id)?.win || windows.get(owner?.getParentWindow()?.id)?.win || null;
});

let filterListManager = null;

function getFilterListManager() {
  if (!filterListManager) {
    filterListManager = new FilterListManager({
      userDataDir: app.getPath('userData'),
      resourcesDir: RESOURCES_DIR,
      lists: [
        { id: 'easylist', url: 'https://easylist.to/easylist/easylist.txt' },
        { id: 'easyprivacy', url: 'https://easylist.to/easylist/easyprivacy.txt' },
      ],
    });
  }
  return filterListManager;
}

// Both engines are cached per profile. Normal windows share switches and
// counters; each private profile has separate state. Filter updates rebuild
// the engines from the same public list data while preserving profile state.
const braveEnginesByProfile = new WeakMap();

function setupBraveEngineForProfile(profile) {
  if (braveEnginesByProfile.has(profile)) {
    return braveEnginesByProfile.get(profile);
  }
  if (!braveEngine.isAvailable()) {
    braveEnginesByProfile.set(profile, null);
    return null;
  }
  const text = getFilterListManager().loadAvailableText();
  const engine = braveEngine.buildEngine(text);
  if (!engine) {
    console.warn(
      'Brave adblock-rust failed to build; using the full-syntax Ghostery fallback.',
      braveEngine.getLoadError()
    );
  }
  braveEnginesByProfile.set(profile, engine);
  return engine;
}

function rebuildBraveEngineForProfile(profile) {
  braveEnginesByProfile.delete(profile);
  return setupBraveEngineForProfile(profile);
}

const adblockEnginesByProfile = new WeakMap();

function setupAdBlockForProfile(profile) {
  if (adblockEnginesByProfile.has(profile)) return adblockEnginesByProfile.get(profile);
  const engine = new CompatibleEngine();
  engine.setEnabled(profile.settings.get('adBlockEnabled', true));
  engine.loadFilterListText(getFilterListManager().loadAvailableText());
  adblockEnginesByProfile.set(profile, engine);
  return engine;
}

let pendingFilterRefresh = null;
function refreshFilterLists({ onlyStale = false } = {}) {
  if (pendingFilterRefresh) return pendingFilterRefresh;
  pendingFilterRefresh = (async () => {
    const flm = getFilterListManager();
    const results = await flm.updateAll({ validate: basicValidate, onlyStale });
    if (results.some((result) => result.ok && !result.skipped)) {
      const text = flm.loadAvailableText();
      const rebuilt = new Set();
      for (const entry of windows.values()) {
        if (rebuilt.has(entry.profile)) continue;
        rebuilt.add(entry.profile);
        entry.adblock.loadFilterListText(text);
        rebuildBraveEngineForProfile(entry.profile);
      }
    }
    return { ok: results.every((result) => result.ok), results, status: flm.getStatus() };
  })().catch((error) => ({ ok: false, error: error.message }))
    .finally(() => { pendingFilterRefresh = null; });
  return pendingFilterRefresh;
}

/** Loads the bundled cosmetic starter list. Kept deliberately separate
 * from setupAdBlockForProfile / FilterListManager (Phase 8: keep cosmetic
 * rules isolated from network rules — different data, different engine). */
function setupCosmeticForProfile() {
  const engine = new CosmeticFilterEngine();
  const starterPath = path.join(RESOURCES_DIR, 'filterlists', 'cosmetic-starter.txt');
  try {
    const text = fs.readFileSync(starterPath, 'utf8');
    engine.loadListText(text);
  } catch (err) {
    console.error('Failed to load cosmetic starter list:', err);
  }
  return engine;
}

/** Shows a permission prompt in the requesting tab's own window and
 * resolves once the user responds via IPC (see permission:respond). */
function promptUserForPermission(origin, permission, label, requestingWebContents) {
  return permissionPrompts.request(origin, permission, label, requestingWebContents);
}

function createWindow({ incognito = false, show = true, restoredSession = null } = {}) {
  const profile = incognito ? createIncognitoProfile() : getNormalProfile(app.getPath('userData'));
  const persistence = incognito ? null : getSessionPersistence();
  const startupBehavior = profile.settings.get('startupBehavior', 'homepage');
  const initialSession = (!incognito && restoredSession?.tabs.length) ? restoredSession : {
    tabs: [{
      url: startupBehavior === 'homepage' ? settingOrDefault('homepage', profile.settings.get('homepage')) : DEFAULT_NEW_TAB_URL,
      pinned: false,
      muted: false,
    }],
    activeIndex: 0,
  };
  let initializingTabs = true;
  const initialTheme = profile.settings.get('theme', 'light') === 'dark' ? 'dark' : 'light';
  // Resolve the theme from this profile on every internal-document request.
  registerBoldProtocolHandlerForSession(profile.ses, { getTheme: () => profile.settings.get('theme', 'light') });
  const adblock = setupAdBlockForProfile(profile);
  const cosmetic = setupCosmeticForProfile();
  const brave = { get: () => setupBraveEngineForProfile(profile) };
  attachAdBlockToSession(profile.ses, adblock, brave);

  attachPermissionsToSession(profile.ses, profile.permissions, (origin, permission, label, requestingWebContents) =>
    promptUserForPermission(origin, permission, label, requestingWebContents)
  );

  // Extensions only exist for the persistent normal profile — see
  // profile.js's note on why Incognito's profile.extensions is null
  // (Electron itself refuses to load extensions into an in-memory
  // session). loadPersisted() shares one completion promise across windows;
  // extensions:list also waits for it before returning the initial state.
  if (profile.extensions) {
    profile.extensions.loadPersisted().catch((err) => {
      console.error('[extensions] loadPersisted failed:', err);
    });
  }

  const win = new BrowserWindow({
    show,
    backgroundColor: chromeBackground(initialTheme),
    width: 1280,
    height: 840,
    autoHideMenuBar: true,
    title: incognito ? 'Bold Browser — Private' : 'Bold Browser',
    icon: path.join(RESOURCES_DIR, 'icons', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'chrome-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The head script applies this before styles or toolbar content can paint.
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query: { theme: initialTheme } });

  const onBeforeInput = (event, input) => handleShortcut(win, tabManager, event, input);
  const tabManager = new TabManager(win, profile, {
    onBeforeInput,
    onTabUpdate: (state) => {
      if (!win.isDestroyed()) win.webContents.send('tabs:update', state);
      if (!initializingTabs) persistence?.updateWindow(win.id, tabManager.serializeSession());
    },
    cosmetic: {
      engine: cosmetic,
      isEnabledForHost: (host) =>
        profile.settings.get('adBlockEnabled', true) &&
        profile.settings.get('cosmeticFilteringEnabled', true) &&
        adblock.isSiteEnabled(host),
    },
    brave,
  });

  const detachDownloads = attachDownloadsToSession(profile.ses, {
    ownsWebContents: contents => {
      if (win.isDestroyed() || !contents || contents.isDestroyed()) return false;
      if ([...tabManager.tabs.values()].some(tab => tab.view.webContents === contents)) return true;
      return BrowserWindow.fromWebContents(contents)?.getParentWindow() === win;
    },
    getDownloadsDir: () => profile.settings.get('downloadLocation') || app.getPath('downloads'),
    onUpdate: (record) => {
      if (win.isDestroyed()) return;
      const list = downloadsByWindow.get(win.id);
      if (!list) return; // A late update must not recreate a closed window's records.
      const idx = list.findIndex((r) => r.id === record.id);
      if (idx >= 0) list[idx] = record;
      else list.push(record);
      downloadsByWindow.set(win.id, list);
      win.webContents.send('downloads:update', record);
    },
  });

  windows.set(win.id, { win, tabManager, profile, adblock, cosmetic, brave, incognito });
  downloadsByWindow.set(win.id, []);
  persistence?.updateWindow(win.id, initialSession);

  // A reload or renderer failure must not leave an invisible panel's space reserved.
  win.webContents.on('did-start-loading', () => tabManager.setChromePanelBottom(0));
  win.webContents.on('render-process-gone', () => tabManager.setChromePanelBottom(0));

  win.webContents.once('did-finish-load', () => {
    const tabs = initialSession.tabs.map(tab => {
      const created = tabManager.createTab(tab.url, { pinned: tab.pinned, activate: false });
      tabManager.setMuted(created.id, tab.muted);
      return created;
    });
    tabManager.activateTab(tabs[initialSession.activeIndex]?.id || tabs[0].id);
    initializingTabs = false;
    persistence?.updateWindow(win.id, tabManager.serializeSession());
  });
  win.webContents.on('did-finish-load', () => {
    win.webContents.send('tabs:update', tabManager.serialize());
  });

  win.webContents.on('before-input-event', onBeforeInput);

  win.on('closed', () => {
    persistence?.closeWindow(win.id);
    permissionPrompts.cancelForWindow(win);
    detachDownloads({ cancel: incognito });
    tabManager.dispose();
    windows.delete(win.id);
    downloadsByWindow.delete(win.id);
    if (incognito) {
      adblockEnginesByProfile.delete(profile);
      braveEnginesByProfile.delete(profile);
      void profile.dispose().catch(error => console.error('[private] Session cleanup failed:', error));
    }
  });

  return win;
}

function createStartupWindows({ show = true } = {}) {
  const profile = getNormalProfile(app.getPath('userData'));
  const saved = profile.settings.get('startupBehavior') === 'continue'
    ? getSessionPersistence().savedWindows() : [];
  return saved.length
    ? saved.map(restoredSession => createWindow({ show, restoredSession }))
    : [createWindow({ show })];
}

/** Opens a small window showing an extension's own popup page
 * (chrome-extension://<id>/<popup.html>), scoped to the SAME session the
 * extension was loaded into — extensions are session-scoped in Electron,
 * so this window's webPreferences.session must match or the
 * chrome-extension:// URL won't resolve. This is a plain approximation
 * of Chrome's toolbar popup (fixed size, no anchoring to the click
 * position) — see EXTENSIONS.md for what's simplified here. */
function openExtensionPopupWindow(profile, popupUrl, parentWin) {
  const popupWin = new BrowserWindow({
    width: 380,
    height: 560,
    resizable: true,
    minimizable: false,
    maximizable: false,
    parent: parentWin,
    autoHideMenuBar: true,
    webPreferences: {
      session: profile.ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  popupWin.setMenu(null);
  popupWin.loadURL(popupUrl);
  return popupWin;
}

function handleShortcut(win, tabManager, event, input) {
  if (input.type !== 'keyDown') return;

  const key = input.key.toLowerCase();
  const ctrlOrCmd = input.control || input.meta;
  const active = tabManager.activeTab();
  let action;
  if (input.alt) {
    if (ctrlOrCmd) return;
    if (!input.shift && ['arrowleft', 'arrowright'].includes(key)) {
      action = () => { if (active) tabManager.pageAction(active.id, key === 'arrowleft' ? 'back' : 'forward'); };
    } else if (input.shift && key === 'r') {
      action = () => { if (active) tabManager.pageAction(active.id, 'reader'); };
    }
  } else if (key === 'f12' && !ctrlOrCmd && !input.shift) {
    action = () => { if (active) tabManager.toggleDevTools(active.id); };
  } else if (!ctrlOrCmd) {
    return;
  } else if (key === 't' && !input.shift) {
    action = () => tabManager.createTab(DEFAULT_NEW_TAB_URL);
  } else if (key === 'w' && !input.shift) {
    action = () => { if (active) tabManager.closeTab(active.id); };
  } else if (key === 't' && input.shift) {
    action = () => tabManager.reopenClosedTab();
  } else if (key === 'i' && input.shift) {
    action = () => { if (active) tabManager.toggleDevTools(active.id); };
  } else if (key === 'l') {
    action = () => {
      win.webContents.focus();
      win.webContents.send('focus-address-bar');
    };
  } else if (key === 'r') {
    action = () => { if (active) tabManager.reload(active.id); };
  } else if (!input.shift && ['s', 'p', 'u'].includes(key)) {
    action = () => { if (active) tabManager.pageAction(active.id, { s: 'save', p: 'print', u: 'source' }[key]); };
  } else if (key === ',') {
    action = () => tabManager.createTab('bold://settings');
  } else if (key === 'tab' && input.shift) {
    action = () => tabManager.switchToPrevious();
  } else if (key === 'tab') {
    action = () => tabManager.switchToNext();
  }

  if (!action) return;
  // Cancel both page key handling and menu accelerators before taking an
  // action that can close or replace the contents dispatching this event.
  event.preventDefault();
  action();
}

function windowEntryFor(event) {
  const winId = BrowserWindow.fromWebContents(event.sender)?.id;
  const entry = windows.get(winId);
  if (entry) return entry;
  // A replacement view can load an internal page while its tab is inactive.
  // Detached views have no native BrowserWindow owner, but still need their
  // own profile's settings and other internal IPC data to initialize the UI.
  for (const candidate of windows.values()) {
    if ([...candidate.tabManager.tabs.values()].some(tab => tab.view.webContents === event.sender)) {
      return candidate;
    }
  }
}

/** True if the IPC call came from either the toolbar/chrome window itself
 * (trusted by construction — our own local UI code) or a bold:// internal
 * page (whose preload only exposes this surface when location.protocol
 * is 'bold:' — see internal-preload.js). This is the main-process-side
 * enforcement of the same rule, in case that client-side gate is ever
 * bypassed by a future bug. */
function isTrustedSender(event) {
  const entry = windowEntryFor(event);
  if (!entry) return false;
  if (entry.win.webContents === event.sender) return true;
  try {
    return event.sender.getURL().startsWith('bold://');
  } catch {
    return false;
  }
}

/** Sends an IPC message to every window whose profile === the given one
 * (e.g. two normal windows sharing the same persistent profile) — same
 * "changes should be visible everywhere using this profile, not just the
 * window that made them" pattern already used for settings:update. */
function broadcastToProfileWindows(profile, channel, payload) {
  for (const other of windows.values()) {
    if (other.profile === profile && !other.win.isDestroyed()) {
      other.win.webContents.send(channel, payload);
    }
  }
}

async function refreshPageProtectionsForProfile(profile) {
  const pending = [];
  for (const entry of windows.values()) {
    if (entry.profile !== profile) continue;
    for (const tab of entry.tabManager.tabs.values()) {
      if (!tab.view.webContents.isDestroyed()) {
        tab.view.webContents.send('youtube:refreshProtection');
        tab.view.webContents.send('facebook:refreshProtection');
      }
      entry.tabManager.applyFacebookFiltering(tab);
      pending.push(entry.tabManager.refreshCosmeticFiltering(tab));
    }
  }
  await Promise.all(pending);
}

function registerIpcHandlers() {
  ipcMain.handle('chrome:setPanelBottom', (e, bottom) => {
    const entry = windowEntryFor(e);
    // Only this window's toolbar may reserve native layout space.
    if (!entry || e.sender !== entry.win.webContents || e.senderFrame !== e.sender.mainFrame) return;
    entry.tabManager.setChromePanelBottom(bottom);
  });
  const findTabEntry = (contents) => {
    for (const entry of windows.values()) {
      for (const tab of entry.tabManager.tabs.values()) {
        if (tab.view.webContents === contents) return entry;
      }
    }
    return null;
  };
  registerYouTubeProtection(ipcMain, findTabEntry);
  registerFacebookProtection(ipcMain, findTabEntry);
  // Native views/windows stay in the main process; invoke replies contain IDs only.
  ipcMain.handle('tabs:new', (e, url) => {
    const tab = windowEntryFor(e)?.tabManager.createTab(url || DEFAULT_NEW_TAB_URL);
    return tab ? { id: tab.id } : null;
  });
  ipcMain.handle('tabs:close', (e, id) => windowEntryFor(e)?.tabManager.closeTab(id));
  ipcMain.handle('tabs:activate', (e, id) => windowEntryFor(e)?.tabManager.activateTab(id));
  ipcMain.handle('tabs:duplicate', (e, id) => windowEntryFor(e)?.tabManager.duplicateTab(id));
  ipcMain.handle('tabs:reopenClosed', (e) => windowEntryFor(e)?.tabManager.reopenClosedTab());
  ipcMain.handle('tabs:setPinned', (e, id, pinned) => windowEntryFor(e)?.tabManager.setPinned(id, pinned));
  ipcMain.handle('tabs:setMuted', (e, id, muted) => windowEntryFor(e)?.tabManager.setMuted(id, muted));

  ipcMain.handle('nav:navigate', (e, id, url) => windowEntryFor(e)?.tabManager.navigate(id, url));
  ipcMain.handle('nav:back', (e, id) => windowEntryFor(e)?.tabManager.goBack(id));
  ipcMain.handle('nav:forward', (e, id) => windowEntryFor(e)?.tabManager.goForward(id));
  ipcMain.handle('nav:reload', (e, id) => windowEntryFor(e)?.tabManager.reload(id));
  ipcMain.handle('nav:stop', (e, id) => windowEntryFor(e)?.tabManager.stop(id));
  ipcMain.handle('nav:toggleDevTools', (e, id) => windowEntryFor(e)?.tabManager.toggleDevTools(id));

  ipcMain.handle('window:new', () => ({ id: createWindow({ incognito: false }).id }));
  ipcMain.handle('window:newIncognito', () => ({ id: createWindow({ incognito: true }).id }));

  ipcMain.handle('adblock:getState', (e) => {
    const entry = windowEntryFor(e);
    if (!entry) return null;
    const activeTab = entry.tabManager.activeTab();
    const host = activeTab ? safeHost(activeTab.url) : '';
    return {
      enabled: entry.adblock.enabled,
      engine: entry.brave.get() ? 'adblock-rust' : 'ghostery',
      nativeError: braveEngine.getLoadError()?.message || null,
      siteEnabled: entry.adblock.isSiteEnabled(host),
      blockedOnSite: entry.adblock.stats.countFor(host),
      totalBlocked: entry.adblock.stats.totalBlocked,
      host,
    };
  });
  ipcMain.handle('adblock:setEnabled', (e, enabled) => {
    if (!isTrustedSender(e)) return;
    const entry = windowEntryFor(e);
    if (!entry) return;
    entry.adblock.setEnabled(enabled);
    entry.profile.settings.set('adBlockEnabled', Boolean(enabled));
    return refreshPageProtectionsForProfile(entry.profile);
  });
  ipcMain.handle('adblock:setSiteEnabled', (e, host, enabled) => {
    if (!isTrustedSender(e)) return;
    const entry = windowEntryFor(e);
    if (!entry) return;
    entry.adblock.setSiteEnabled(host, enabled);
    return refreshPageProtectionsForProfile(entry.profile);
  });
  ipcMain.handle('adblock:updateLists', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted_sender' };
    const entry = windowEntryFor(e);
    if (!entry) return { ok: false, error: 'no_window' };
    return refreshFilterLists();
  });

  ipcMain.handle('history:get', (e) => windowEntryFor(e)?.profile.history.all() || []);
  ipcMain.handle('history:clear', (e) => windowEntryFor(e)?.profile.history.clear());
  ipcMain.handle('bookmarks:add', (e, url, title) => windowEntryFor(e)?.profile.bookmarks.add(url, title));
  ipcMain.handle('bookmarks:remove', (e, url) => windowEntryFor(e)?.profile.bookmarks.remove(url));
  ipcMain.handle('bookmarks:get', (e) => windowEntryFor(e)?.profile.bookmarks.all() || []);

  ipcMain.handle('downloads:get', (e) => {
    const winId = BrowserWindow.fromWebContents(e.sender)?.id;
    return downloadsByWindow.get(winId) || [];
  });

  ipcMain.handle('settings:get', (e) => {
    const entry = windowEntryFor(e);
    return entry ? entry.profile.settings.data : {};
  });
  ipcMain.handle('settings:set', async (e, key, value) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'Open Settings from the browser to change this value.' };
    const entry = windowEntryFor(e);
    if (!entry) return { ok: false, error: 'This window is no longer available. Reopen Settings and try again.' };
    try {
      value = validateSetting(key, value);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    try {
      entry.profile.settings.set(key, value);
    } catch {
      return { ok: false, error: 'Could not save this setting. Check that your profile folder is writable and try again.' };
    }
    if (key === 'adBlockEnabled') entry.adblock.setEnabled(Boolean(value));
    const protectionRefresh = ['adBlockEnabled', 'youtubeAdSkipEnabled', 'cosmeticFilteringEnabled'].includes(key)
      ? refreshPageProtectionsForProfile(entry.profile) : undefined;
    // Push the change to every window sharing this profile (e.g. the
    // toolbar's own theme needs to update live when changed from a
    // bold://settings tab, which is a different webContents entirely).
    for (const other of windows.values()) {
      if (other.profile === entry.profile && !other.win.isDestroyed()) {
        if (key === 'theme') other.win.setBackgroundColor(chromeBackground(value));
        other.win.webContents.send('settings:update', { key, value });
      }
    }
    await protectionRefresh;
    return { ok: true, value };
  });

  // Permissions (Phase 14) — settings-page-only surface.
  ipcMain.handle('permissions:get', (e) => {
    if (!isTrustedSender(e)) return [];
    return windowEntryFor(e)?.profile.permissions.all() || [];
  });
  ipcMain.handle('permissions:remove', (e, origin, permission) => {
    if (!isTrustedSender(e)) return;
    windowEntryFor(e)?.profile.permissions.forget(origin, permission);
  });
  ipcMain.handle('permission:respond', (e, id, decision, remember) => {
    if (e.senderFrame !== e.sender.mainFrame) return false;
    return permissionPrompts.respond(id, decision, remember, e.sender);
  });

  // Clear browsing data (Phase 17/19).
  ipcMain.handle('browsingData:clear', async (e, options = {}) => {
    if (!isTrustedSender(e)) return { ok: false };
    const entry = windowEntryFor(e);
    if (!entry) return { ok: false };
    const { history = true, cache = true, cookies = false } = options;
    const failed = [];
    for (const [selected, label, clear] of [
      [history, 'browsing history', () => entry.profile.history.clear()],
      // Omit the storage filter to include localStorage, IndexedDB, file systems,
      // service workers and Cache Storage as well as cookies. Stop workers before
      // clearing the HTTP cache so they cannot repopulate it during that step.
      [cookies, 'cookies and site data', () => entry.profile.ses.clearStorageData()],
      [cache, 'cached files', () => entry.profile.ses.clearCache()],
    ]) {
      if (!selected) continue;
      try {
        await clear();
      } catch {
        failed.push(label);
      }
    }
    if (failed.length) {
      return { ok: false, error: `Could not clear ${failed.join(', ')}. Some selected data may have been cleared.` };
    }
    return { ok: true };
  });

  // Extensions — bold://extensions is the management UI (see
  // internalPages.js); the toolbar's puzzle-piece menu and per-icon
  // buttons use these same channels. See EXTENSIONS.md for what this
  // does and doesn't support.
  ipcMain.handle('extensions:list', async (e) => {
    const entry = windowEntryFor(e);
    const extensions = entry?.profile.extensions;
    if (!extensions) return [];
    await extensions.loadPersisted();
    return extensions.list();
  });

  ipcMain.handle('extensions:addUnpacked', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted_sender' };
    const entry = windowEntryFor(e);
    if (!entry) return { ok: false, error: 'no_window' };
    if (!entry.profile.extensions) {
      return { ok: false, error: 'Extensions are not available in Incognito windows.' };
    }

    const result = await dialog.showOpenDialog(entry.win, {
      title: 'Select an unpacked extension folder (the one containing manifest.json)',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    try {
      await entry.profile.extensions.addUnpacked(result.filePaths[0]);
      broadcastToProfileWindows(entry.profile, 'extensions:update');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:setEnabled', async (e, extensionPath, enabled) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted_sender' };
    const entry = windowEntryFor(e);
    if (!entry || !entry.profile.extensions) return { ok: false, error: 'not_available' };
    try {
      await entry.profile.extensions.setEnabled(extensionPath, enabled);
      broadcastToProfileWindows(entry.profile, 'extensions:update');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:remove', async (e, extensionPath) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted_sender' };
    const entry = windowEntryFor(e);
    if (!entry || !entry.profile.extensions) return { ok: false, error: 'not_available' };
    await entry.profile.extensions.remove(extensionPath);
    broadcastToProfileWindows(entry.profile, 'extensions:update');
    return { ok: true };
  });

  ipcMain.handle('extensions:openPopup', (e, extensionId) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted_sender' };
    const entry = windowEntryFor(e);
    if (!entry || !entry.profile.extensions) return { ok: false, error: 'not_available' };
    const loaded = entry.profile.extensions.getLoadedById(extensionId);
    if (!loaded) return { ok: false, error: 'extension_not_loaded' };
    const popupUrl = popupUrlFor(loaded);
    if (!popupUrl) return { ok: false, error: 'no_popup' };
    openExtensionPopupWindow(entry.profile, popupUrl, entry.win);
    return { ok: true };
  });

  ipcMain.handle('app:getInfo', () => ({
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    v8Version: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
  }));
}

function safeHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Called explicitly by bootstrap.js. Electron's default-app loader can
// keep require.main pointed at its own "electron" module, even for the
// app entry file, so require.main === module is not a startup signal.
function startApp() {
  // GPU policy is process-wide and must be set synchronously before app readiness.
  // Read the normal profile's settings without constructing its Electron session.
  const settings = loadProfileSettings(path.join(app.getPath('userData'), 'profiles', 'default'));
  if (settings.get('hardwareAcceleration') === false) app.disableHardwareAcceleration();

  app.whenReady().then(() => {
    registerBoldProtocolHandlerForSession(session.defaultSession);
    registerIpcHandlers();
    createStartupWindows();
    if (!braveEngine.isAvailable()) {
      console.info('[adblock] Using Ghostery (optional Rust engine unavailable).');
    } else {
      console.info('[adblock] Using Brave Rust engine.');
    }
    void refreshFilterLists({ onlyStale: true });
    const refreshTimer = setInterval(() => { void refreshFilterLists({ onlyStale: true }); }, UPDATE_INTERVAL_MS);
    refreshTimer.unref();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createStartupWindows();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

module.exports = { startApp, createWindow, createStartupWindows, registerIpcHandlers, windowEntryFor };

// Defense-in-depth alongside sandbox:true / contextIsolation:true above —
// explicitly deny attaching webviews.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
});
