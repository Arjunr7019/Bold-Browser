'use strict';

// Exercise the production IPC and settings page with an isolated, offline profile.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile, loadProfileSettings } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/settings-' + Date.now());
const profileDir = path.join(root, 'profiles/default');
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
fs.mkdirSync(profileDir, { recursive: true });
// Reproduce the legacy scheme-less homepage on startup.
fs.writeFileSync(path.join(profileDir, 'settings.json'), JSON.stringify({ homepage: 'fixture.test/start' }));
app.on('session-created', ses => {
  for (const scheme of ['http', 'https']) {
    ses.protocol.handle(scheme, () => new Response('<!doctype html><title>Settings fixture</title><body>Offline fixture</body>', {
      headers: { 'content-type': 'text/html' },
    }));
  }
});
const deadline = setTimeout(() => { console.error('Settings smoke timed out'); app.exit(1); }, 30000);
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = getNormalProfile(root);
  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    const { tabManager: manager, profile } = windowEntryFor({ sender: win.webContents });
    await until(() => manager.activeTab() && !manager.activeTab().loading, 'Startup tab did not load');
    if (!incognito) assert.equal(manager.activeTab().view.webContents.getURL(), 'https://fixture.test/start');
    const tab = manager.createTab('bold://settings');
    const contents = tab.view.webContents;
    contents.setBackgroundThrottling(false);
    await once(contents, 'did-finish-load');
    await until(() => contents.executeJavaScript("document.getElementById('homepage').value !== ''"), 'Settings did not initialize');
    const run = code => contents.executeJavaScript(code);
    const set = (key, value) => run(`window.boldInternal.setSetting(${JSON.stringify(key)}, ${JSON.stringify(value)})`);
    const before = JSON.stringify(profile.settings.data);
    for (const [key, value] of [['unknown', true], ['__proto__', {}], ['theme', 'invalid'],
      ['startupBehavior', 'invalid'], ['homepage', {}], ['homepage', 'javascript:alert(1)'],
      ['searchEngineUrl', 42], ['searchEngineUrl', 'https://search.test/'], ['javascriptEnabled', 'false']]) {
      const result = await set(key, value);
      assert.equal(result.ok, false, `Accepted invalid ${key}`);
      assert.ok(result.error);
      assert.equal(JSON.stringify(profile.settings.data), before);
    }

    // Blur an invalid template and verify the inline message, input retention and saved value.
    const savedTemplate = profile.settings.get('searchEngineUrl');
    await run(`{
      document.querySelector('[data-section="search"]').click();
      const search = document.getElementById('searchEngineUrl');
      search.value = 'https://search.test/';
      search.dispatchEvent(new Event('blur'));
    }`);
    await until(() => run("!document.getElementById('searchEngineUrlError').hidden"), 'Invalid search error was not shown');
    assert.equal(await run("document.getElementById('searchEngineUrl').getAttribute('aria-invalid')"), 'true');
    assert.equal(await run("document.getElementById('searchEngineUrl').value"), 'https://search.test/');
    assert.match(await run("document.getElementById('searchEngineUrlError').textContent"), /%s/);
    assert.equal(profile.settings.get('searchEngineUrl'), savedTemplate);

    for (const theme of ['light', 'dark']) {
      assert.equal((await set('theme', theme)).ok, true);
      await run(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      // Let the hidden native view paint before capturing the new theme.
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await new Promise(resolve => setTimeout(resolve, 100));
      const capture = await contents.capturePage();
      assert.ok(capture.getSize().width > 500 && capture.getSize().height > 300, 'Settings capture was empty');
      fs.writeFileSync(path.join(root, `search-error-${incognito ? 'private' : 'normal'}-${theme}.png`), capture.toPNG());
    }

    await run(`{
      const search = document.getElementById('searchEngineUrl');
      search.value = 'https://search.test/?q=%s';
      search.dispatchEvent(new Event('input'));
      search.dispatchEvent(new Event('blur'));
    }`);
    await until(() => profile.settings.get('searchEngineUrl') === 'https://search.test/?q=%s', 'Corrected template was not saved');
    assert.equal(await run("document.getElementById('searchEngineUrlError').hidden"), true);
    assert.equal(await run("document.getElementById('searchEngineUrl').hasAttribute('aria-invalid')"), false);

    await run(`{
      document.querySelector('[data-section="general"]').click();
      const home = document.getElementById('homepage');
      home.value = '${incognito ? 'private' : 'normal'}.test';
      home.dispatchEvent(new Event('blur'));
    }`);
    const homepage = `https://${incognito ? 'private' : 'normal'}.test/`;
    await until(() => run(`document.getElementById('homepage').value === '${homepage}'`), 'Homepage was not normalized in the field');
    assert.equal(profile.settings.get('homepage'), homepage);
    if (!incognito) assert.equal(loadProfileSettings(profileDir).get('homepage'), homepage);
    else assert.equal(normal.settings.get('homepage'), 'https://normal.test/');

    // A new window must use the normalized, saved homepage.
    if (!incognito) {
      const restarted = createWindow({ show: false });
      const restartedManager = windowEntryFor({ sender: restarted.webContents }).tabManager;
      await until(() => restartedManager.activeTab() && !restartedManager.activeTab().loading, 'Saved homepage did not load');
      assert.equal(restartedManager.activeTab().view.webContents.getURL(), homepage);
      restarted.destroy();
    }
    manager.navigate(tab.id, 'cats & dogs');
    await until(() => !tab.loading && tab.view.webContents.getURL() === 'https://search.test/?q=cats%20%26%20dogs', 'Search did not preserve the query');
    console.log(`PASS ${incognito ? 'private' : 'normal'}: IPC validation, inline errors, correction, normalized homepage, search and profile isolation`);
    win.destroy();
    if (incognito) await profile.dispose();
  }
  clearTimeout(deadline);
  console.log(`SCREENSHOTS ${root}`);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
