'use strict';

// Real toolbar address-bar events, production IPC and native tab views.
// All windows stay hidden and use isolated profiles and local HTTPS fixtures.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/internal-navigation-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Internal navigation smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
function configure(ses) {
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Website fixture</title><body>Website</body>', {
    headers: { 'content-type': 'text/html' },
  }));
}
async function inspect(contents, expression) {
  contents.debugger.attach('1.3');
  try {
    const { result, exceptionDetails } = await contents.debugger.sendCommand('Runtime.evaluate', {
      expression, returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined);
    return result.value;
  } finally {
    contents.debugger.detach();
  }
}
async function address(win, tab, url) {
  await win.webContents.executeJavaScript(`
    addressBar.focus(); addressBar.value = ${JSON.stringify(url)};
    addressBar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); true;
  `);
  const parsed = new URL(url.trim());
  // Electron registers bold: as a standard scheme and adds the root slash.
  if (!parsed.pathname) parsed.pathname = '/';
  const expected = parsed.href;
  await until(() => !tab.loading && tab.view.webContents.getURL() === expected,
    `Address-bar navigation did not finish: ${url}`);
}
async function checkInternal(tab, page) {
  const contents = tab.view.webContents;
  assert.equal(contents.getLastWebPreferences().javascript, true);
  assert.equal(await contents.executeJavaScript('typeof window.boldInternal'), 'object',
    `Internal bridge missing at ${contents.getURL()}`);
  // Check actual page script initialization, not just the presence of a bridge.
  const initialized = {
    settings: 'document.getElementById("homepage").value !== ""',
    about: 'document.querySelectorAll("#info dd").length === 6',
    extensions: 'document.getElementById("extList").textContent.includes("No extensions loaded yet")',
  };
  await until(() => contents.executeJavaScript(initialized[page]), `${page} UI failed to initialize`);
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = getNormalProfile(root);
  configure(normal.ses);
  normal.settings.set('homepage', 'https://fixture.test/');

  for (const incognito of [false, true]) {
    for (const javascript of [true, false]) {
      if (!incognito) normal.settings.set('javascriptEnabled', javascript);
      const win = createWindow({ incognito, show: false });
      const { tabManager: manager, profile } = windowEntryFor({ sender: win.webContents });
      if (incognito) {
        configure(profile.ses);
        profile.settings.set('homepage', 'https://fixture.test/');
        profile.settings.set('javascriptEnabled', javascript);
      }
      await once(win.webContents, 'did-finish-load');
      const tab = manager.activeTab();
      await until(() => !tab.loading, 'Initial website did not load');
      await until(() => win.webContents.executeJavaScript(`latestState.activeId === ${JSON.stringify(tab.id)}`), 'Toolbar did not receive tab state');
      manager.setPinned(tab.id, true);
      manager.setMuted(tab.id, true);
      const order = [...manager.order];

      for (const page of ['settings', 'about', 'extensions']) {
        for (const scheme of ['bold', 'BoLd']) {
          const oldContents = tab.view.webContents;
          await address(win, tab, ` ${scheme}://${page} `);
          await checkInternal(tab, page);
          await until(() => oldContents.isDestroyed(), 'Website contents survived the transition');
          assert.equal(manager.activeId, tab.id);
          assert.deepEqual(manager.order, order);
          assert.equal(tab.pinned, true);
          assert.equal(tab.view.webContents.isAudioMuted(), true);
          assert.equal(tab.view.webContents.navigationHistory.canGoBack(), false);

          const internalContents = tab.view.webContents;
          await address(win, tab, 'https://fixture.test/');
          await until(() => internalContents.isDestroyed(), 'Internal contents survived the transition');
          assert.equal(tab.view.webContents.getLastWebPreferences().javascript, javascript);
          assert.equal(await inspect(tab.view.webContents, 'typeof window.boldInternal'), 'undefined');
        }
      }

      // Inactive tabs also need the correct preload without becoming visible.
      const background = manager.createTab('https://fixture.test/background', { activate: false });
      await once(background.view.webContents, 'did-finish-load');
      await win.webContents.executeJavaScript(`window.boldBrowser.navigate(${JSON.stringify(background.id)}, 'BOLD://settings')`);
      await until(() => !background.loading, 'Background internal page did not load');
      await checkInternal(background, 'settings');
      assert.equal(manager.activeId, tab.id);
      assert.equal(win.contentView.children.includes(background.view), false);

      // Direct creation uses the same classification as address-bar transitions.
      const direct = manager.createTab('BOLD://about');
      await once(direct.view.webContents, 'did-finish-load');
      await checkInternal(direct, 'about');
      win.destroy();
      if (incognito) await profile.dispose();
      console.log(`PASS ${incognito ? 'private' : 'normal'}, website JavaScript ${javascript ? 'on' : 'off'}: address-bar Settings/About/Extensions, mixed-case schemes, bridge isolation, tab flags and background/direct creation`);
    }
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
