'use strict';

// Exercise live settings through production IPC against local page fixtures.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');

app.setPath('userData', path.join(__dirname, '../build/adblock-smoke/cosmetic-toggle-' + Date.now()));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.on('session-created', ses => ses.protocol.handle('https', () => new Response(
  '<!doctype html><body><div class="ad-banner">Starter ad</div><div class="native-ad">Native ad</div><p>Article</p>',
  { headers: { 'content-type': 'text/html' } }
)));
const deadline = setTimeout(() => { console.error('Cosmetic toggle smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error('Timed out waiting for fixture');
}

async function windowFixture(incognito) {
  const win = createWindow({ show: false, incognito });
  const entry = windowEntryFor({ sender: win.webContents });
  // Deterministic native resources exercise the Brave CSS path on every build.
  entry.brave.get = () => ({
    check: () => false,
    urlCosmeticResources: () => ({ hide_selectors: ['.native-ad'], injected_script: 'window.scriptletRuns = (window.scriptletRuns || 0) + 1' }),
  });
  await until(() => entry.tabManager.activeTab() && !entry.tabManager.activeTab().loading && !win.webContents.isLoading());
  const tabs = [];
  for (const host of ['cosmetics.fixture.test', 'other.fixture.test']) {
    const tab = entry.tabManager.createTab(`https://${host}/`);
    await once(tab.view.webContents, 'did-finish-load');
    const contents = tab.view.webContents;
    await until(async () => (await contents.executeJavaScript('window.scriptletRuns')) === 1);
    tabs.push(contents);
  }
  return { win, entry, tabs, control: code => win.webContents.executeJavaScript(`window.boldBrowser.${code}`) };
}

async function verify(contents, hidden) {
  const displays = await contents.executeJavaScript(
    '[".ad-banner", ".native-ad", "p"].map(s => getComputedStyle(document.querySelector(s)).display)'
  );
  assert.deepEqual(displays, hidden ? ['none', 'none', 'block'] : ['block', 'block', 'block']);
  assert.equal(await contents.executeJavaScript('window.scriptletRuns'), 1, 'settings changes must not reload or rerun scriptlets');
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = await windowFixture(false);
  const shared = await windowFixture(false);
  const privateWindow = await windowFixture(true);
  const normalTabs = [...normal.tabs, ...shared.tabs];
  for (const contents of [...normalTabs, ...privateWindow.tabs]) await verify(contents, true);

  for (let cycle = 0; cycle < 2; cycle++) {
    await normal.control('setSetting("cosmeticFilteringEnabled", false)');
    for (const contents of normalTabs) await verify(contents, false);
    for (const contents of privateWindow.tabs) await verify(contents, true);
    await normal.control('setSetting("cosmeticFilteringEnabled", true)');
    for (const contents of normalTabs) await verify(contents, true);
  }
  await normal.control('setSiteAdBlockEnabled("cosmetics.fixture.test", false)');
  for (const fixture of [normal, shared]) {
    await verify(fixture.tabs[0], false);
    await verify(fixture.tabs[1], true);
  }
  await normal.control('setSiteAdBlockEnabled("cosmetics.fixture.test", true)');
  for (const contents of normalTabs) await verify(contents, true);
  for (const call of ['setAdBlockEnabled(false)', 'setSetting("adBlockEnabled", false)']) {
    await normal.control(call);
    for (const contents of normalTabs) await verify(contents, false);
    await normal.control('setAdBlockEnabled(true)');
    for (const contents of normalTabs) await verify(contents, true);
  }
  await privateWindow.control('setSetting("cosmeticFilteringEnabled", false)');
  for (const contents of privateWindow.tabs) await verify(contents, false);
  for (const contents of normalTabs) await verify(contents, true);

  for (const fixture of [normal, shared, privateWindow]) fixture.win.destroy();
  console.log('PASS live starter/Brave CSS toggles: existing/background tabs, shared windows, profile isolation, global/site switches, repeated enable/disable, no reload');
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
