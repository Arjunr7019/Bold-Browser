'use strict';

// Hold toolbar settings and website responses to expose the actual initial
// surfaces. All windows are hidden and all HTTPS responses are local fixtures.
const { app, ipcMain, WebContentsView } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
// Chromium cannot capture a view before its first document/frame exists.
// Record calls to the real native background setter during that blank phase.
const backgrounds = new WeakMap();
const setBackgroundColor = WebContentsView.prototype.setBackgroundColor;
WebContentsView.prototype.setBackgroundColor = function (color) {
  backgrounds.set(this, color.toLowerCase());
  return setBackgroundColor.call(this, color);
};
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');
const { DEFAULT_NEW_TAB_URL } = require('../src/main/tabManager');

const baseline = process.argv.includes('--baseline');
const screenshots = !process.argv.includes('--no-screenshots');
const root = path.join(__dirname, '../build/adblock-smoke/startup-theme-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Startup theme smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
const pendingPages = new WeakMap();
function configure(ses) {
  const pending = new Map();
  pendingPages.set(ses, pending);
  ses.protocol.handle('https', request => new Promise(resolve => { pending.set(request.url, resolve); }));
  return pending;
}
const page = () => new Response('<!doctype html><title>Authored website</title><body style="background:white;color:black">Website content</body>', {
  headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
});
const toolbarState = `({ theme: document.documentElement.dataset.theme,
  background: getComputedStyle(document.documentElement).backgroundColor,
  colorScheme: getComputedStyle(document.documentElement).colorScheme })`;
async function capture(contents, label) {
  const image = await contents.capturePage();
  assert.equal(image.isEmpty(), false, 'Initial surface must be painted');
  if (screenshots) {
    const file = path.join(root, label + '.png');
    fs.writeFileSync(file, image.toPNG());
    console.log(`SCREENSHOT ${file}`);
  }
}
async function finishPage(tab, pending) {
  const contents = tab.view.webContents;
  const loaded = once(contents, 'did-finish-load');
  for (const resolve of pending.values()) resolve(page());
  pending.clear();
  await loaded;
  assert.equal(await contents.executeJavaScript("getComputedStyle(document.body).backgroundColor"), 'rgb(255, 255, 255)');
}

app.whenReady().then(async () => {
  const normal = getNormalProfile(root);
  normal.settings.set('theme', 'dark');
  normal.settings.set('homepage', 'https://fixture.test/slow-start');
  const normalPending = configure(normal.ses);
  registerIpcHandlers();
  const settingsReplies = new Map();
  ipcMain.removeHandler('settings:get');
  ipcMain.handle('settings:get', event => {
    const settings = windowEntryFor(event)?.profile.settings.data || {};
    if (event.sender.getURL().startsWith('file:')) {
      return new Promise(resolve => settingsReplies.set(event.sender.id, () => resolve(settings)));
    }
    return settings;
  });

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    win.webContents.setBackgroundThrottling(false);
    const { tabManager: manager, profile } = windowEntryFor({ sender: win.webContents });
    const pending = incognito ? configure(profile.ses) : normalPending;
    if (incognito) profile.settings.set('homepage', 'https://fixture.test/slow-start');
    const initialTheme = incognito ? 'light' : 'dark';
    await once(win.webContents, 'did-finish-load');
    await until(() => settingsReplies.has(win.webContents.id) && pending.size, 'Initial requests did not arrive');
    const state = await win.webContents.executeJavaScript(toolbarState);
    const initial = manager.activeTab();
    initial.view.webContents.setBackgroundThrottling(false);
    const canvas = backgrounds.get(initial.view) || '#ffffff';
    if (screenshots) await capture(win.webContents, `launch-${initialTheme}-toolbar`);
    console.log(`${baseline ? 'BASELINE' : 'EARLY'} launch: ${JSON.stringify({ native: win.getBackgroundColor(), ...state, canvas })}`);
    if (baseline) { clearTimeout(deadline); app.exit(0); return; }
    assert.equal(state.theme, initialTheme, 'Toolbar must have its theme while settings IPC is still pending');
    assert.equal(state.colorScheme, initialTheme);
    assert.equal(win.getBackgroundColor().toLowerCase(), initialTheme === 'dark' ? '#1e1f22' : '#f2f2f4');
    assert.equal(canvas, initialTheme === 'dark' ? '#1e1f22' : '#ffffff');
    settingsReplies.get(win.webContents.id)();
    settingsReplies.delete(win.webContents.id);
    await finishPage(initial, pending);

    for (const theme of ['dark', 'light']) {
      await win.webContents.executeJavaScript(`window.boldBrowser.setSetting('theme', ${JSON.stringify(theme)})`);
      await until(() => win.webContents.executeJavaScript(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`), 'Live toolbar theme did not update');
      assert.equal(win.getBackgroundColor().toLowerCase(), theme === 'dark' ? '#1e1f22' : '#f2f2f4');
      // Use the actual toolbar API with no URL, including its default new-tab URL.
      const result = await win.webContents.executeJavaScript('window.boldBrowser.newTab()');
      const tab = manager.tabs.get(result.id);
      tab.view.webContents.setBackgroundThrottling(false);
      await until(() => pending.has(DEFAULT_NEW_TAB_URL), 'Default new tab did not request its normal destination');
      const blank = backgrounds.get(tab.view) || '#ffffff';
      assert.equal(blank, theme === 'dark' ? '#1e1f22' : '#ffffff', 'New-tab canvas must match the current theme before headers arrive');
      await finishPage(tab, pending);
      // A page that relies on the normal white canvas must retain readable text.
      const loaded = once(tab.view.webContents, 'did-finish-load');
      manager.navigate(tab.id, 'https://fixture.test/transparent');
      await until(() => pending.has('https://fixture.test/transparent'), 'Transparent fixture did not request');
      pending.get('https://fixture.test/transparent')(new Response('<!doctype html><title>Default colors</title><body>Black text</body>', {
        headers: { 'content-type': 'text/html' },
      }));
      pending.clear();
      await loaded;
      assert.equal(backgrounds.get(tab.view), '#ffffff', 'Website canvas must return to its normal default after loading');
      assert.equal(await tab.view.webContents.executeJavaScript('getComputedStyle(document.body).color'), 'rgb(0, 0, 0)');
    }
    if (incognito) assert.equal(normal.settings.get('theme'), 'light', 'Private changes must not affect the normal profile');
    win.destroy();
    if (incognito) await profile.dispose();
    console.log(`PASS ${incognito ? 'private' : 'normal'}: early toolbar, native launch surface, dark/light new tabs, live theme changes and website colors`);
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
