'use strict';

// Production windows and internal pages, hidden, with isolated profiles.
// Delay settings replies so a light-first render cannot hide behind fast IPC.
const { app, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const baseline = process.argv.includes('--baseline');
const screenshots = !process.argv.includes('--no-screenshots');
const root = path.join(__dirname, '../build/adblock-smoke/theme-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Theme smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
function configure(ses) {
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Theme fixture</title><body>Website</body>', {
    headers: { 'content-type': 'text/html' },
  }));
}
async function loadedTab(manager, url, options) {
  const tab = manager.createTab(url, options);
  tab.view.webContents.setBackgroundThrottling(false);
  await once(tab.view.webContents, 'did-finish-load');
  return tab;
}
const readTheme = `({
  theme: document.documentElement.getAttribute('data-theme'),
  background: getComputedStyle(document.documentElement).backgroundColor,
  colorScheme: getComputedStyle(document.documentElement).colorScheme,
  settingsLoaded: document.getElementById('homepage')?.value !== '',
})`;
async function pendingSettings(tab, theme, label, screenshot = false) {
  const contents = tab.view.webContents;
  const state = await contents.executeJavaScript(readTheme);
  assert.equal(state.settingsLoaded, false, 'The measurement must precede the delayed settings reply');
  if (screenshot) {
    const capture = await contents.capturePage();
    const file = path.join(root, `settings-${theme}-pending.png`);
    fs.writeFileSync(file, capture.toPNG());
    console.log(`SCREENSHOT ${file}`);
  }
  console.log(`${baseline ? 'BASELINE' : 'EARLY'} ${label}: ${JSON.stringify(state)}`);
  if (baseline) return;
  assert.equal(state.theme, theme, 'Saved theme must be in place before settings IPC resolves');
  assert.equal(state.background, theme === 'dark' ? 'rgb(30, 31, 34)' : 'rgb(250, 250, 250)');
  assert.equal(state.colorScheme, theme);
  await until(() => contents.executeJavaScript("document.getElementById('homepage').value !== ''"), 'Settings did not initialize');
}

app.whenReady().then(async () => {
  const normal = getNormalProfile(root);
  normal.settings.set('homepage', 'https://fixture.test/');
  normal.settings.set('theme', 'dark');
  configure(normal.ses);
  registerIpcHandlers();
  ipcMain.removeHandler('settings:get');
  ipcMain.handle('settings:get', async event => {
    // Resolve ownership while the sender is alive. A delayed reply may finish
    // after About/Extensions tabs are destroyed during fixture teardown.
    const settings = windowEntryFor(event)?.profile.settings.data || {};
    if (event.sender.getURL().startsWith('bold:')) await pause(800);
    return settings;
  });

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    const { tabManager: manager, profile } = windowEntryFor({ sender: win.webContents });
    if (incognito) {
      configure(profile.ses);
      profile.settings.set('homepage', 'https://fixture.test/');
    }
    await until(() => manager.activeTab() && !manager.activeTab().loading, 'Initial website did not load');

    for (const theme of ['dark', 'light']) {
      profile.settings.set('theme', theme);
      const settings = await loadedTab(manager, 'bold://settings');
      await pendingSettings(settings, theme, `${incognito ? 'private' : 'normal'} new Settings`, screenshots && !incognito);
      if (baseline) {
        clearTimeout(deadline);
        app.exit(0);
        return;
      }
      // HTML must already carry the correct theme even with no renderer IPC.
      const response = await profile.ses.fetch('bold://settings/');
      assert.ok((await response.text()).includes(`<html data-theme="${theme}">`));

      const reloaded = once(settings.view.webContents, 'did-finish-load');
      manager.reload(settings.id);
      await reloaded;
      await pendingSettings(settings, theme, 'reloaded Settings');

      // Inactive internal views have no native BrowserWindow owner. Their
      // document must still receive their own profile's theme before activation.
      const inactive = await loadedTab(manager, 'bold://settings', { activate: false });
      await pendingSettings(inactive, theme, 'inactive Settings');
      manager.activateTab(inactive.id);
      assert.equal((await inactive.view.webContents.executeJavaScript(readTheme)).theme, theme);

      const website = await loadedTab(manager, 'https://fixture.test/');
      manager.navigate(website.id, 'bold://settings');
      await once(website.view.webContents, 'did-finish-load');
      await pendingSettings(website, theme, 'website-to-Settings replacement');

      for (const page of ['about', 'extensions']) {
        const tab = await loadedTab(manager, `bold://${page}`);
        assert.equal((await tab.view.webContents.executeJavaScript(readTheme)).theme, theme);
      }
      console.log(`PASS ${incognito ? 'private' : 'normal'} ${theme}: correct early theme, reload, inactive tab, view replacement and other internal pages`);
    }
    // A private profile's selection must not change the normal profile.
    if (incognito) assert.equal(normal.settings.get('theme'), 'light');
    win.destroy();
    if (incognito) await profile.dispose();
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
