'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain } = require('electron');

const { TabManager } = require('./tabManager');
const { getNormalProfile, createIncognitoProfile } = require('./profile');
const { AdBlockEngine } = require('./adblock/engine');
const { CosmeticFilterEngine } = require('./adblock/cosmeticEngine');
const { FilterListManager, basicValidate } = require('./adblock/filterListManager');
const { attachAdBlockToSession } = require('./adblock/sessionBridge');
const { attachDownloadsToSession } = require('./downloads');
const { attachPermissionsToSession } = require('./permissions');
const { registerBoldScheme, registerBoldProtocolHandler } = require('./internalPages');

const RESOURCES_DIR = path.join(__dirname, '..', '..', 'resources');

// protocol.registerSchemesAsPrivileged MUST run before app is ready —
// this has to happen at module load time, not inside whenReady().
registerBoldScheme();

// Windows keyed by BrowserWindow id, each with its own TabManager +
// profile + adblock/cosmetic engines.
const windows = new Map(); // winId -> { win, tabManager, profile, adblock, cosmetic, incognito }
const downloadsByWindow = new Map(); // winId -> record[]
const pendingPermissionPrompts = new Map(); // requestId -> resolve fn

let filterListManager = null;

function getFilterListManager() {
  if (!filterListManager) {
    filterListManager = new FilterListManager({
      userDataDir: app.getPath('userData'),
      lists: [
        // Placeholder — point at a real, licensed, maintained filter list
        // before shipping. See FILTERS.md.
        { id: 'primary', url: 'https://example-filterlist.invalid/list.txt' },
      ],
    });
  }
  return filterListManager;
}

function setupAdBlockForProfile(profile) {
  const engine = new AdBlockEngine();
  engine.setEnabled(profile.settings.get('adBlockEnabled', true));

  const flm = getFilterListManager();
  const cached = flm.loadCachedText();
  const text = cached || flm.loadBundledStarterText(RESOURCES_DIR);
  if (text) {
    try {
      engine.loadFilterListText(text);
    } catch (err) {
      console.error('Failed to load filter list text, starting with empty rules:', err);
    }
  }

  attachAdBlockToSession(profile.ses, engine);
  return engine;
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
  const owningWin =
    BrowserWindow.fromWebContents(requestingWebContents) ||
    [...windows.values()][0]?.win;
  if (!owningWin || owningWin.isDestroyed()) {
    return Promise.resolve({ decision: 'denied', remember: false });
  }
  const id = crypto.randomUUID();
  owningWin.webContents.send('permission:request', { id, origin, permission, label });
  return new Promise((resolve) => pendingPermissionPrompts.set(id, resolve));
}

function createWindow({ incognito = false } = {}) {
  const profile = incognito ? createIncognitoProfile() : getNormalProfile(app.getPath('userData'));
  const adblock = setupAdBlockForProfile(profile);
  const cosmetic = setupCosmeticForProfile();

  attachPermissionsToSession(profile.ses, profile.permissions, (origin, permission, label, requestingWebContents) =>
    promptUserForPermission(origin, permission, label, requestingWebContents)
  );

  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    title: incognito ? 'Bold Browser — Private' : 'Bold Browser',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'chrome-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  attachDownloadsToSession(profile.ses, {
    getDownloadsDir: () => profile.settings.get('downloadLocation') || app.getPath('downloads'),
    onUpdate: (record) => {
      const list = downloadsByWindow.get(win.id) || [];
      const idx = list.findIndex((r) => r.id === record.id);
      if (idx >= 0) list[idx] = record;
      else list.push(record);
      downloadsByWindow.set(win.id, list);
      if (!win.isDestroyed()) win.webContents.send('downloads:update', record);
    },
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  const tabManager = new TabManager(win, profile, {
    onTabUpdate: (state) => {
      if (!win.isDestroyed()) win.webContents.send('tabs:update', state);
    },
    cosmetic: {
      engine: cosmetic,
      isEnabledForHost: (host) =>
        profile.settings.get('adBlockEnabled', true) &&
        profile.settings.get('cosmeticFilteringEnabled', true) &&
        adblock.isSiteEnabled(host),
    },
  });

  windows.set(win.id, { win, tabManager, profile, adblock, cosmetic, incognito });
  downloadsByWindow.set(win.id, []);

  win.webContents.on('did-finish-load', () => {
    const startupBehavior = profile.settings.get('startupBehavior', 'homepage');
    const homepage = profile.settings.get('homepage', 'https://example.com');
    tabManager.createTab(startupBehavior === 'homepage' ? homepage : 'https://example.com');
  });

  registerShortcuts(win, tabManager);

  win.on('closed', () => {
    windows.delete(win.id);
    downloadsByWindow.delete(win.id);
  });

  return win;
}

function registerShortcuts(win, tabManager) {
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const ctrlOrCmd = input.control || input.meta;
    if (!ctrlOrCmd) return;

    const key = input.key.toLowerCase();
    if (key === 't' && !input.shift) {
      tabManager.createTab('https://example.com');
    } else if (key === 'w' && !input.shift) {
      const active = tabManager.activeTab();
      if (active) tabManager.closeTab(active.id);
    } else if (key === 't' && input.shift) {
      tabManager.reopenClosedTab();
    } else if (key === 'l') {
      win.webContents.send('focus-address-bar');
    } else if (key === 'r') {
      const active = tabManager.activeTab();
      if (active) tabManager.reload(active.id);
    } else if (key === ',') {
      tabManager.createTab('bold://settings');
    } else if (key === 'tab' && input.shift) {
      tabManager.switchToPrevious();
    } else if (key === 'tab' && !input.shift) {
      tabManager.switchToNext();
    }
  });
}

function windowEntryFor(event) {
  const winId = BrowserWindow.fromWebContents(event.sender)?.id;
  return windows.get(winId);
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

function registerIpcHandlers() {
  ipcMain.handle('tabs:new', (e, url) => windowEntryFor(e)?.tabManager.createTab(url || 'https://example.com'));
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

  ipcMain.handle('window:new', () => createWindow({ incognito: false }));
  ipcMain.handle('window:newIncognito', () => createWindow({ incognito: true }));

  ipcMain.handle('adblock:getState', (e) => {
    const entry = windowEntryFor(e);
    if (!entry) return null;
    const activeTab = entry.tabManager.activeTab();
    const host = activeTab ? safeHost(activeTab.url) : '';
    return {
      enabled: entry.adblock.enabled,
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
    if (entry.profile.persistent) entry.profile.settings.set('adBlockEnabled', enabled);
  });
  ipcMain.handle('adblock:setSiteEnabled', (e, host, enabled) => {
    windowEntryFor(e)?.adblock.setSiteEnabled(host, enabled);
  });
  ipcMain.handle('adblock:updateLists', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted_sender' };
    const entry = windowEntryFor(e);
    if (!entry) return { ok: false, error: 'no_window' };
    const flm = getFilterListManager();
    const results = await flm.updateAll({ validate: basicValidate });
    const text = flm.loadCachedText();
    if (text) {
      try {
        entry.adblock.loadFilterListText(text);
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    }
    return { ok: true, results, status: flm.getStatus() };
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
  ipcMain.handle('settings:set', (e, key, value) => {
    if (!isTrustedSender(e)) return;
    windowEntryFor(e)?.profile.settings.set(key, value);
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
  ipcMain.handle('permission:respond', (_e, id, decision, remember) => {
    const resolve = pendingPermissionPrompts.get(id);
    if (resolve) {
      pendingPermissionPrompts.delete(id);
      resolve({ decision, remember });
    }
  });

  // Clear browsing data (Phase 17/19).
  ipcMain.handle('browsingData:clear', async (e, options = {}) => {
    if (!isTrustedSender(e)) return { ok: false };
    const entry = windowEntryFor(e);
    if (!entry) return { ok: false };
    const { history = true, cache = true, cookies = false } = options;
    if (history) entry.profile.history.clear();
    if (cache) await entry.profile.ses.clearCache();
    if (cookies) await entry.profile.ses.clearStorageData({ storages: ['cookies'] });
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

app.whenReady().then(() => {
  registerBoldProtocolHandler();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Defense-in-depth alongside sandbox:true / contextIsolation:true above —
// explicitly deny attaching webviews.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
});
