'use strict';

// Hold real Electron extension loading until the production toolbars query it.
const { app, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');
const { ExtensionStore } = require('../src/main/store');

const root = path.join(__dirname, '../build/adblock-smoke/extension-startup-' + Date.now());
const profileDir = path.join(root, 'profiles/default');
const extensionDir = path.join(root, 'popup-extension');
const missingDir = path.join(root, 'missing-extension');
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
fs.mkdirSync(extensionDir, { recursive: true });
fs.mkdirSync(profileDir, { recursive: true });
fs.writeFileSync(path.join(extensionDir, 'manifest.json'), JSON.stringify({
  manifest_version: 3, name: 'Restored popup fixture', version: '1.0',
  action: { default_popup: 'popup.html' },
}));
fs.writeFileSync(path.join(extensionDir, 'popup.html'), '<!doctype html><title>Restored popup</title><body>Restored extension</body>');
fs.writeFileSync(path.join(profileDir, 'settings.json'), JSON.stringify({ homepage: 'https://fixture.test/' }));
const store = new ExtensionStore(path.join(profileDir, 'extensions.json'));
for (const [folder, id] of [[extensionDir, 'previous-id'], [missingDir, 'missing-id']]) {
  store.add({ path: folder, id, name: 'Persisted fixture', version: '1.0', enabled: true });
}
app.on('session-created', ses => {
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Startup fixture</title>', {
    headers: { 'content-type': 'text/html' },
  }));
});
const deadline = setTimeout(() => { console.error('Extension startup smoke timed out'); app.exit(1); }, 30000);
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

app.whenReady().then(async () => {
  const requests = new Map(), completions = new Map();
  const handle = ipcMain.handle;
  // Observe the real handler without substituting its behavior.
  try {
    ipcMain.handle = function (channel, listener) {
      return handle.call(this, channel, channel === 'extensions:list' ? async (event, ...args) => {
        const id = windowEntryFor(event)?.win.id;
        requests.set(id, (requests.get(id) || 0) + 1);
        const result = await listener(event, ...args);
        completions.set(id, (completions.get(id) || 0) + 1);
        return result;
      } : listener);
    };
    registerIpcHandlers();
  } finally {
    ipcMain.handle = handle;
  }

  const normal = getNormalProfile(root);
  const manager = normal.extensions;
  const api = manager._api();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const loads = [];
  manager._api = () => ({
    loadExtension: async (...args) => {
      loads.push(args[0]);
      await gate;
      return api.loadExtension(...args);
    },
    getAllExtensions: () => api.getAllExtensions(),
  });

  const normalWindows = [createWindow({ show: false }), createWindow({ show: false })];
  const privateWindow = createWindow({ incognito: true, show: false });
  for (const win of [...normalWindows, privateWindow]) {
    await until(() => requests.has(win.id), 'Toolbar did not make its initial extension query');
  }
  assert.equal(loads.length, 1, 'Shared windows started duplicate extension loading');
  await until(() => completions.has(privateWindow.id), 'Private toolbar waited for normal extension loading');
  assert.deepEqual(await privateWindow.webContents.executeJavaScript('window.boldBrowser.getExtensions()'), []);
  for (const win of normalWindows) {
    assert.equal(completions.has(win.id), false, 'Initial query returned before extension readiness');
    assert.equal(await win.webContents.executeJavaScript('document.querySelectorAll("#extensionIcons button").length'), 0);
  }
  // Closing a window while its request is pending must not affect the others.
  normalWindows[1].destroy();
  release();
  await manager.loadPersisted();
  const win = normalWindows[0];
  await until(() => win.webContents.executeJavaScript('document.querySelectorAll("#extensionIcons button").length === 1'),
    'Restored popup never appeared in the toolbar');
  assert.equal(requests.get(win.id), 1, 'Toolbar required another extension operation to refresh');
  assert.equal(await win.webContents.executeJavaScript('document.querySelector("#extensionIcons button").title'), 'Restored popup fixture');
  const listed = await win.webContents.executeJavaScript('window.boldBrowser.getExtensions()');
  assert.equal(listed[0].running, true);
  assert.ok(listed[0].popupUrl.startsWith('chrome-extension://'));
  assert.equal(listed[1].running, false);
  assert.ok(listed[1].lastError, 'Failed restoration was not included in the initial state');
  assert.deepEqual(loads, [extensionDir, missingDir]);

  // Later windows see the same ready state without reloading the extension.
  const laterWindow = createWindow({ show: false });
  await until(() => laterWindow.webContents.executeJavaScript('document.querySelectorAll("#extensionIcons button").length === 1'),
    'A later window did not show the restored extension');
  assert.equal(loads.length, 2);
  laterWindow.destroy();
  win.destroy();
  privateWindow.destroy();
  clearTimeout(deadline);
  console.log('PASS extension startup: delayed real popup, shared readiness, initial toolbar state, failed load, closed window, later window and private isolation');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
