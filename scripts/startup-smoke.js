'use strict';

// Load the actual package entry. Pass --visible to also verify that the
// launcher allows the native window to show; default checks stay hidden.
const electron = require('electron');
const { app, BrowserWindow } = electron;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const visible = process.argv.includes('--visible');
const gpuMode = process.argv.find(arg => arg.startsWith('--hardware-acceleration='))?.split('=')[1]
  || (visible ? 'on' : 'off');
assert.ok(['on', 'off', 'default'].includes(gpuMode), 'Unknown hardware acceleration test mode');

const root = path.join(__dirname, '../build/adblock-smoke/startup-' + Date.now());
app.setPath('userData', root);
fs.mkdirSync(path.join(root, 'profiles/default'), { recursive: true });
const settings = { homepage: 'https://fixture.test/' };
if (gpuMode !== 'default') settings.hardwareAcceleration = gpuMode === 'on';
fs.writeFileSync(path.join(root, 'profiles/default/settings.json'), JSON.stringify(settings));
let disableCalls = 0;
const disableHardwareAcceleration = app.disableHardwareAcceleration.bind(app);
app.disableHardwareAcceleration = () => {
  assert.equal(app.isReady(), false, 'GPU policy must be applied before readiness');
  disableCalls++;
  disableHardwareAcceleration();
};
const gpuReady = new Promise(resolve => app.once('gpu-info-update', resolve));
// Fresh, valid filter fixtures keep startup's background update offline.
fs.mkdirSync(path.join(root, 'filterlists'), { recursive: true });
for (const list of ['easylist', 'easyprivacy']) {
  fs.copyFileSync(path.join(__dirname, '../resources/filterlists', list + '.txt'), path.join(root, 'filterlists', list + '.txt'));
}
app.on('session-created', ses => {
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Startup fixture</title><body>Website</body>', {
    headers: { 'content-type': 'text/html' },
  }));
});
const deadline = setTimeout(() => { console.error('Package entry failed to start a browser window'); app.exit(1); }, 15000);
const hiddenWindow = new Proxy(BrowserWindow, {
  construct(target, [options], newTarget) {
    return Reflect.construct(target, [{ ...options, show: false }], newTarget);
  },
});
const mainPath = path.join(__dirname, '../src/main/main.js');
const originalLoad = Module._load;
try {
  Module._load = function (request, parent, ...args) {
    if (!visible && request === 'electron' && parent?.filename === mainPath) {
      return { app, BrowserWindow: hiddenWindow, ipcMain: electron.ipcMain,
        session: electron.session, dialog: electron.dialog };
    }
    return originalLoad.call(this, request, parent, ...args);
  };
  require(path.join(__dirname, '..', require('../package.json').main));
} catch (error) {
  console.error(error);
  app.exit(1);
} finally {
  Module._load = originalLoad;
}

async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
}
app.whenReady().then(async () => {
  assert.equal(disableCalls, gpuMode === 'off' ? 1 : 0, 'Package entry ignored the saved GPU policy');
  await gpuReady;
  if (gpuMode === 'off') {
    assert.equal(app.isHardwareAccelerationEnabled(), false, 'Electron hardware acceleration is still enabled');
  }
  console.log(`PASS GPU startup: ${gpuMode}, hardware acceleration enabled=${app.isHardwareAccelerationEnabled()}`);
  await until(() => BrowserWindow.getAllWindows().length === 1, 'Package entry did not create its startup window');
  const [win] = BrowserWindow.getAllWindows();
  const { windowEntryFor } = require('../src/main/main');
  const entry = windowEntryFor({ sender: win.webContents });
  await until(() => entry.tabManager.activeTab() && !entry.tabManager.activeTab().loading, 'Startup tab did not load');
  assert.equal(win.isVisible(), visible, 'Native startup window visibility does not match the requested mode');
  if (visible) {
    const screenshot = await win.webContents.capturePage();
    const bitmap = screenshot.toBitmap();
    assert.ok(screenshot.getSize().width > 0 && screenshot.getSize().height > 0);
    const colors = new Set();
    for (let offset = 0; offset < bitmap.length; offset += 4) colors.add(bitmap.readUInt32LE(offset));
    assert.ok(colors.size > 20, 'Toolbar capture is blank');
  }
  assert.equal(entry.tabManager.order.length, 1);
  assert.equal(entry.tabManager.activeTab().view.webContents.getURL(), 'https://fixture.test/');
  const created = await win.webContents.executeJavaScript('window.boldBrowser.newTab("bold://settings")');
  assert.deepEqual(created, { id: entry.tabManager.activeId });
  await until(() => !entry.tabManager.activeTab().loading, 'Internal page did not load');
  assert.equal(await entry.tabManager.activeTab().view.webContents.executeJavaScript('typeof window.boldInternal'), 'object');
  clearTimeout(deadline);
  console.log(`PASS package entry: ${visible ? 'visible native window and painted toolbar' : 'hidden window'}, homepage, toolbar IPC and internal protocol/bridge`);
  win.destroy();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
