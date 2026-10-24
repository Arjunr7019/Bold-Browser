'use strict';

// Exercise production browser APIs on the exact runtime recorded in the lockfile.
// All windows are hidden; profiles, extensions, and HTTPS responses are fixtures.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { TabManager } = require('../src/main/tabManager');
const { BrowserProfile, createIncognitoProfile } = require('../src/main/profile');
const { registerBoldScheme, registerBoldProtocolHandlerForSession } = require('../src/main/internalPages');
const { labelFor } = require('../src/main/permissions');
const { popupUrlFor } = require('../src/main/extensions');

const root = path.join(__dirname, '../build/adblock-smoke/runtime-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
registerBoldScheme();
const deadline = setTimeout(() => { console.error('Runtime smoke test timed out'); app.exit(1); }, 45000);
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const lockedVersion = require('../package-lock.json').packages['node_modules/electron'].version;
  assert.equal(process.versions.electron, lockedVersion, 'running binary must match the lockfile');
  assert.equal(labelFor('display-capture'), 'share your screen');

  const normal = new BrowserProfile({ id: 'runtime-normal', partition: 'persist:runtime-normal',
    persistent: true, userDataDir: path.join(root, 'profile') });
  let currentProfile;
  ipcMain.handle('settings:get', () => currentProfile.settings.data);
  ipcMain.handle('permissions:get', () => []);
  ipcMain.handle('extensions:list', () => []);

  for (const profile of [normal, createIncognitoProfile()]) {
    currentProfile = profile;
    registerBoldProtocolHandlerForSession(profile.ses);
    profile.ses.protocol.handle('https', () => new Response(
      '<!doctype html><title>Runtime fixture</title><body>Local fixture</body>',
      { headers: { 'content-type': 'text/html' } }
    ));
    const win = new BrowserWindow({ show: false, webPreferences: {
      preload: path.join(__dirname, '../src/preload/chrome-preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    } });
    await win.loadFile(path.join(__dirname, '../src/renderer/index.html'));
    assert.equal(await win.webContents.executeJavaScript('typeof window.boldBrowser.navigate'), 'function');

    const manager = new TabManager(win, profile, {
      onTabUpdate: state => win.webContents.send('tabs:update', state),
    });
    const tab = manager.createTab('https://runtime.test/first');
    const contents = tab.view.webContents;
    await once(contents, 'did-finish-load');
    assert.equal(manager.serialize().tabs[0].canGoBack, false);
    assert.deepEqual(await contents.executeJavaScript('[typeof window.require, typeof window.boldBrowser, typeof window.boldInternal]'),
      ['undefined', 'undefined', 'undefined']);
    const preferences = contents.getLastWebPreferences();
    assert.equal(preferences.sandbox, true);
    assert.equal(preferences.contextIsolation, true);
    assert.equal(preferences.nodeIntegration, false);

    let loaded = once(contents, 'did-finish-load');
    manager.navigate(tab.id, 'https://runtime.test/second');
    await loaded;
    assert.equal(manager.serialize().tabs[0].canGoBack, true);
    loaded = once(contents, 'did-finish-load');
    manager.goBack(tab.id);
    await loaded;
    assert.equal(contents.getURL(), 'https://runtime.test/first');
    assert.equal(manager.serialize().tabs[0].canGoForward, true);
    loaded = once(contents, 'did-finish-load');
    manager.goForward(tab.id);
    await loaded;
    assert.equal(contents.getURL(), 'https://runtime.test/second');

    const navigation = once(contents, 'will-navigate');
    await contents.executeJavaScript('location.href = "bold://settings"; true');
    const [event] = await navigation;
    assert.equal(event.url, 'bold://settings/');
    assert.equal(event.defaultPrevented, true, 'page navigation to internal URLs must stay blocked');
    assert.equal(contents.getURL(), 'https://runtime.test/second');

    const internal = manager.createTab('bold://settings');
    await once(internal.view.webContents, 'did-finish-load');
    assert.equal(await internal.view.webContents.executeJavaScript('typeof window.boldInternal.getSettings'), 'function');
    const settings = await internal.view.webContents.executeJavaScript('window.boldInternal.getSettings()');
    assert.equal(settings.theme, profile.settings.get('theme'));

    for (const id of [...manager.order]) manager.closeTab(id);
    win.destroy();
    console.log(`PASS ${profile.persistent ? 'normal' : 'private'}: tab navigation/history, internal pages, sandboxed preloads`);
  }

  const extensionDir = path.join(root, 'extension');
  fs.mkdirSync(extensionDir, { recursive: true });
  fs.writeFileSync(path.join(extensionDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Runtime smoke fixture', version: '1.0.0',
    action: { default_popup: 'popup.html' },
  }));
  fs.writeFileSync(path.join(extensionDir, 'popup.html'), '<!doctype html><body>Extension fixture</body>');
  const extension = await normal.extensions.addUnpacked(extensionDir);
  assert.equal(normal.extensions.list()[0].running, true);
  const popup = new BrowserWindow({ show: false, webPreferences: {
    session: normal.ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  await popup.loadURL(popupUrlFor(extension));
  assert.equal(await popup.webContents.executeJavaScript('document.body.textContent'), 'Extension fixture');
  popup.destroy();
  await normal.extensions.setEnabled(extensionDir, false);
  assert.equal(normal.extensions.list()[0].running, false);
  await normal.extensions.setEnabled(extensionDir, true);
  assert.equal(normal.extensions.list()[0].running, true);
  await normal.extensions.remove(extensionDir);
  assert.equal(normal.extensions.list().length, 0);
  console.log('PASS extensions: load, popup, disable, enable, remove');
  console.log(`PASS Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; Node ${process.versions.node}`);
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
