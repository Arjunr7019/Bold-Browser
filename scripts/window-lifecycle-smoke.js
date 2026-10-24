'use strict';

// Real production windows, hidden and isolated from the user's browser profile.
const { app, BrowserWindow, webContents } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/windows-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Window lifecycle smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
const fixture = () => new Response(`<!doctype html><title>Lifecycle fixture</title><body>
<script>addEventListener('beforeunload', event => { event.preventDefault(); event.returnValue = ''; });</script>
</body>`, { headers: { 'content-type': 'text/html' } });
function configure(ses) {
  ses.protocol.handle('https', request => new URL(request.url).pathname === '/pending'
    ? new Promise(() => {}) : fixture());
}
async function ready(win) {
  await once(win.webContents, 'did-finish-load');
  const entry = windowEntryFor({ sender: win.webContents });
  const tab = entry.tabManager.activeTab();
  if (tab.view.webContents.isLoading()) await once(tab.view.webContents, 'did-finish-load');
  return entry;
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = getNormalProfile(root);
  configure(normal.ses);
  normal.settings.set('homepage', 'https://keeper.test/');
  normal.settings.set('theme', 'dark');
  const keeper = createWindow({ show: false });
  const keeperEntry = await ready(keeper);
  const keeperContents = keeperEntry.tabManager.activeTab().view.webContents;
  await keeperContents.executeJavaScript('localStorage.setItem("keeper", "keep"); document.cookie="keeper=keep; path=/";');
  const baselineDownloadListeners = normal.ses.listenerCount('will-download');
  const baselineIds = new Set(webContents.getAllWebContents().map(contents => contents.id));

  for (const incognito of [false, true]) {
    for (const action of ['close', 'destroy']) {
      const win = createWindow({ incognito, show: false });
      const entry = windowEntryFor({ sender: win.webContents });
      if (incognito) configure(entry.profile.ses);
      await ready(win);
      const manager = entry.tabManager;
      const origin = `https://${incognito ? 'private' : 'normal'}-${action}.test`;
      const background = manager.createTab(origin + '/background', { activate: false });
      await once(background.view.webContents, 'did-finish-load');
      const active = manager.createTab(origin + '/active');
      await once(active.view.webContents, 'did-finish-load');
      await active.view.webContents.executeJavaScript('localStorage.setItem("marker", "private-data"); document.cookie="marker=1; path=/";');
      if (incognito) {
        entry.profile.settings.set('theme', 'dark');
        entry.profile.permissions.remember(origin, 'media', 'granted');
        assert.equal(entry.profile.ses.isPersistent(), false);
      }

      await active.view.webContents.executeJavaScript('void Notification.requestPermission(); true', true);
      await until(() => win.webContents.executeJavaScript('!!currentPermissionRequest'), 'Permission request did not reach its owning window');
      const pendingId = await win.webContents.executeJavaScript('currentPermissionRequest.id');
      const loading = manager.createTab(origin + '/pending', { activate: false });
      assert.equal(loading.loading, true);
      const tabs = [...manager.tabs.values()];
      const contents = tabs.map(tab => tab.view.webContents);
      const listeners = tabs.flatMap(tab => tab._listeners.map(([event, listener]) => [tab.view.webContents, event, listener]));
      let updatesAfterClose = 0;
      const previousUpdate = manager.onTabUpdate;
      manager.onTabUpdate = state => { if (win.isDestroyed()) updatesAfterClose++; else previousUpdate(state); };

      const closed = once(win, 'closed');
      win[action]();
      await closed;
      await until(() => contents.every(contents => contents.isDestroyed()), 'Tab contents survived window closure');
      assert.equal(manager.tabs.size, 0);
      assert.deepEqual(manager.order, []);
      assert.deepEqual(manager._closedStack, []);
      assert.equal(manager.activeId, null);
      assert.equal(manager.onTabUpdate, null);
      assert.equal(updatesAfterClose, 0);
      for (const [contents, event, listener] of listeners) assert.equal(contents.listeners(event).includes(listener), false);
      manager.dispose(); // Teardown must tolerate repeated calls.
      assert.equal(manager.createTab(origin + '/resurrect'), null);
      assert.equal(normal.ses.listenerCount('will-download'), baselineDownloadListeners);
      const lateResponse = await keeper.webContents.executeJavaScript(
        `window.boldBrowser.respondPermission(${JSON.stringify(pendingId)}, "granted", true)`);
      assert.equal(lateResponse, false);

      if (incognito) {
        await entry.profile.dispose(); // Wait for the cleanup started by production's closed handler.
        assert.equal(entry.profile.settings.get('theme'), 'light');
        assert.deepEqual(entry.profile.permissions.all(), []);
        assert.deepEqual(await entry.profile.ses.cookies.get({ url: origin }), []);
        const probe = new BrowserWindow({ show: false, webPreferences: { session: entry.profile.ses, sandbox: true } });
        await probe.loadURL(origin + '/probe');
        assert.equal(await probe.webContents.executeJavaScript('localStorage.getItem("marker")'), null);
        probe.destroy();
      }
      assert.equal(keeperContents.isDestroyed(), false);
      assert.equal(normal.settings.get('theme'), 'dark');
      assert.equal(await keeperContents.executeJavaScript('localStorage.getItem("keeper")'), 'keep');
      assert.equal((await normal.ses.cookies.get({ url: 'https://keeper.test/' }))[0].value, 'keep');
      console.log(`PASS ${incognito ? 'private' : 'normal'} ${action}: active/background/loading tabs destroyed, prompts cancelled, listeners released`);
    }
  }
  const remainingIds = webContents.getAllWebContents().map(contents => contents.id);
  assert.deepEqual(remainingIds.sort(), [...baselineIds].sort(), 'No candidate window/tab contents may remain');
  keeper.destroy();
  clearTimeout(deadline);
  console.log('PASS private cookies/storage cleared; surviving normal window and profile unaffected');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
