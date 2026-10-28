'use strict';

// Exercise real invoke replies through the production toolbar preload.
// Force only BrowserWindow's visibility option off: constructors, views,
// IPC handlers and structured cloning all remain real Electron behavior.
const electron = require('electron');
const { app, BrowserWindow } = electron;
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const mainPath = path.join(__dirname, '../src/main/main.js');
const hiddenWindow = new Proxy(BrowserWindow, {
  construct(target, [options], newTarget) {
    return Reflect.construct(target, [{ ...options, show: false }], newTarget);
  },
});
// Electron's native exports are read-only. Supply the constructor proxy
// only to main.js while loading it, then immediately restore the loader.
const originalLoad = Module._load;
let browserMain;
try {
  Module._load = function (request, parent, ...args) {
    if (request === 'electron' && parent?.filename === mainPath) {
      return { app, BrowserWindow: hiddenWindow, ipcMain: electron.ipcMain,
        session: electron.session, dialog: electron.dialog };
    }
    return originalLoad.call(this, request, parent, ...args);
  };
  browserMain = require('../src/main/main');
} catch (error) {
  console.error(error);
  app.exit(1);
} finally {
  Module._load = originalLoad;
}
const { createWindow, registerIpcHandlers, windowEntryFor } = browserMain;
const { getNormalProfile } = require('../src/main/profile');
const { DEFAULT_NEW_TAB_URL } = require('../src/main/tabManager');

const root = path.join(__dirname, '../build/adblock-smoke/creation-ipc-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Creation IPC smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
const configured = new WeakSet();
function configure(ses) {
  if (configured.has(ses)) return;
  configured.add(ses);
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Creation fixture</title><body>Website</body>', {
    headers: { 'content-type': 'text/html' },
  }));
}
async function ready(win) {
  await until(() => !win.webContents.isLoading(), 'Toolbar did not load');
  const entry = windowEntryFor({ sender: win.webContents });
  await until(() => entry.tabManager.activeTab() && !entry.tabManager.activeTab().loading,
    'Initial tab did not load');
  return entry;
}

app.whenReady().then(async () => {
  // Cover sessions created inside both window-creation IPC handlers before
  // their startup tabs can load, without any live network requests.
  app.on('session-created', configure);
  configure(getNormalProfile(root).ses);
  registerIpcHandlers();

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito });
    const { tabManager: manager, profile } = await ready(win);

    // Await the public API's promise itself: cloning failures must reject
    // this test even if the tab or window was successfully created.
    for (const [argument, expectedUrl] of [
      ['"bold://settings"', 'bold://settings/'],
      ['"https://fixture.test/explicit"', 'https://fixture.test/explicit'],
      ['', DEFAULT_NEW_TAB_URL],
    ]) {
      const count = manager.order.length;
      const result = await win.webContents.executeJavaScript(`window.boldBrowser.newTab(${argument})`);
      const tab = manager.activeTab();
      assert.deepEqual(result, { id: tab.id });
      assert.equal(manager.order.length, count + 1, 'Creation must happen exactly once');
      await until(() => !tab.loading, 'Created tab did not load');
      assert.equal(tab.view.webContents.getURL(), expectedUrl);
      assert.equal(typeof tab.view.webContents.getURL, 'function', 'Native contents must remain usable in main');
      assert.equal(await tab.view.webContents.executeJavaScript('typeof window.boldInternal'),
        expectedUrl.startsWith('bold:') ? 'object' : 'undefined');
      await until(() => win.webContents.executeJavaScript(
        `latestState.activeId === ${JSON.stringify(result.id)}`), 'Toolbar did not receive the created tab');
    }

    for (const [method, privateWindow] of [['newWindow', false], ['newIncognitoWindow', true]]) {
      const count = BrowserWindow.getAllWindows().length;
      const result = await win.webContents.executeJavaScript(`window.boldBrowser.${method}()`);
      assert.deepEqual(Object.keys(result), ['id']);
      assert.equal(typeof result.id, 'number');
      const created = BrowserWindow.fromId(result.id);
      assert.ok(created, 'Returned ID must identify the new native window');
      assert.equal(created.isVisible(), false, 'Smoke test must keep new windows hidden');
      assert.equal(BrowserWindow.getAllWindows().length, count + 1);
      const createdEntry = await ready(created);
      assert.equal(createdEntry.incognito, privateWindow);
      assert.equal(createdEntry.profile.persistent, !privateWindow);
      assert.equal(manager.order.length, 4, 'New window must not create a tab in its source window');
      created.destroy();
      if (privateWindow) await createdEntry.profile.dispose();
    }

    manager.dispose();
    assert.equal(await win.webContents.executeJavaScript('window.boldBrowser.newTab()'), null,
      'Unavailable tab creation must return a serializable empty result');
    assert.equal(manager.order.length, 0);
    win.destroy();
    if (incognito) await profile.dispose();
    console.log(`PASS ${incognito ? 'private' : 'normal'} sender: tab/internal/default creation, normal/private window creation, cloneable IDs, exactly-once effects, tab updates and disposed-manager result`);
  }
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
