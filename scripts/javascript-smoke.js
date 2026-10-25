'use strict';

// Production windows and IPC, hidden, with isolated profiles and local responses.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/javascript-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('JavaScript smoke test timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
function configure(ses) {
  ses.protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.pathname === '/redirect') return Response.redirect('https://fixture.test/page');
    if (url.pathname === '/external.js') return new Response('window.externalScriptRan = true;', {
      headers: { 'content-type': 'text/javascript' },
    });
    return new Response(`<!doctype html><title>JavaScript fixture</title>
      <script>window.inlineScriptRan = true;</script><script src="/external.js"></script>
      <body><button onclick="window.handlerRan = true">Run</button><noscript id="nojs">Scripts disabled</noscript>
      ${url.pathname === '/frame' ? '' : '<iframe src="/frame"></iframe>'}</body>`, {
      headers: { 'content-type': 'text/html' },
    });
  });
}
async function checkScripts(tab, enabled) {
  const contents = tab.view.webContents;
  assert.equal(contents.getLastWebPreferences().javascript, enabled);
  // Use DevTools to inspect disabled pages without relying on page script
  // execution. Fixture scripts, event handlers and frames must obey policy.
  const flags = await inspect(contents, `
    document.querySelector('button').click();
    [window.inlineScriptRan === true, window.externalScriptRan === true,
     window.handlerRan === true, document.querySelector('iframe').contentWindow.inlineScriptRan === true]
  `);
  assert.deepEqual(flags, [enabled, enabled, enabled, enabled]);
  assert.equal(await inspect(contents, 'typeof window.boldInternal'), 'undefined');
}
async function inspect(contents, expression) {
  contents.debugger.attach('1.3');
  try {
    const { result, exceptionDetails } = await contents.debugger.sendCommand('Runtime.evaluate', {
      expression, returnByValue: true,
    });
    assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
    return result.value;
  } finally {
    contents.debugger.detach();
  }
}
async function loadedTab(manager, url, options) {
  const tab = manager.createTab(url, options);
  await once(tab.view.webContents, 'did-finish-load');
  return tab;
}
async function navigate(manager, tab, url) {
  manager.navigate(tab.id, url);
  await once(tab.view.webContents, 'did-finish-load');
}
async function settingsReady(tab, enabled) {
  await until(() => tab.view.webContents.executeJavaScript(
    `document.getElementById('homepage').value !== ''`), 'Settings script did not initialize');
  assert.equal(await tab.view.webContents.executeJavaScript(
    'document.getElementById("javascriptEnabled").checked'), enabled);
}
async function setJavaScript(tab, enabled) {
  // Exercise the actual Settings control and its production IPC handler.
  await tab.view.webContents.executeJavaScript(`
    {
      const checkbox = document.getElementById('javascriptEnabled');
      checkbox.checked = ${enabled}; checkbox.dispatchEvent(new Event('change'));
    }
    true;
  `);
  await until(() => tab.view.webContents.executeJavaScript(
    `window.boldInternal.getSettings().then(settings => settings.javascriptEnabled === ${enabled})`),
  'Settings change was not applied');
}

app.whenReady().then(async () => {
  // Read the disabled preference from disk before the first normal tab exists.
  const profileDir = path.join(root, 'profiles/default');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'settings.json'), JSON.stringify({
    javascriptEnabled: false, homepage: 'https://fixture.test/page',
  }));
  const normal = getNormalProfile(root);
  configure(normal.ses);
  registerIpcHandlers();

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    const { profile, tabManager: manager } = windowEntryFor({ sender: win.webContents });
    if (incognito) {
      configure(profile.ses);
      profile.settings.set('javascriptEnabled', false);
      profile.settings.set('homepage', 'https://fixture.test/page');
    }
    await once(win.webContents, 'did-finish-load');
    const first = manager.activeTab();
    await once(first.view.webContents, 'did-finish-load');
    await checkScripts(first, false);
    const settings = await loadedTab(manager, 'bold://settings');
    assert.equal(settings.view.webContents.getLastWebPreferences().javascript, true);
    await settingsReady(settings, false);

    await setJavaScript(settings, true);
    let loaded = once(first.view.webContents, 'did-finish-load');
    manager.reload(first.id);
    await loaded;
    await checkScripts(first, false); // Existing contents retain their policy.
    const enabled = await loadedTab(manager, 'https://fixture.test/page');
    await checkScripts(enabled, true);
    await setJavaScript(settings, false);
    loaded = once(enabled.view.webContents, 'did-finish-load');
    manager.reload(enabled.id);
    await loaded;
    await checkScripts(enabled, true);
    const disabled = await loadedTab(manager, 'https://fixture.test/redirect', { pinned: true });
    await checkScripts(disabled, false);
    manager.closeTab(disabled.id);
    manager.reopenClosedTab();
    const reopened = manager.activeTab();
    await once(reopened.view.webContents, 'did-finish-load');
    await checkScripts(reopened, false);

    // Ordinary -> internal -> website, preserving tab identity and flags.
    manager.setMuted(reopened.id, true);
    const oldContents = reopened.view.webContents;
    await navigate(manager, reopened, 'bold://settings');
    await settingsReady(reopened, false);
    await until(() => oldContents.isDestroyed(), 'Old website contents survived replacement');
    await navigate(manager, reopened, 'https://fixture.test/page');
    await checkScripts(reopened, false);
    assert.equal(manager.activeId, reopened.id);
    assert.equal(reopened.pinned, true);
    assert.equal(reopened.view.webContents.isAudioMuted(), true);
    assert.equal(reopened.view.webContents.navigationHistory.canGoBack(), false);

    // A link from internal UI must also shed its JavaScript exception.
    await navigate(manager, reopened, 'bold://settings');
    await settingsReady(reopened, false);
    const internalContents = reopened.view.webContents;
    await internalContents.executeJavaScript(`
      const link = document.createElement('a'); link.href = 'https://fixture.test/redirect';
      document.body.append(link); link.click(); true;
    `);
    await until(() => reopened.view.webContents !== internalContents && !reopened.loading,
      'Internal link did not switch to website contents');
    await checkScripts(reopened, false);

    // Renderer navigation may never acquire internal UI privileges.
    const blocked = once(enabled.view.webContents, 'will-navigate');
    await enabled.view.webContents.executeJavaScript('location.href = "bold://settings"; true');
    assert.equal((await blocked)[0].defaultPrevented, true);
    assert.equal(enabled.view.webContents.getURL(), 'https://fixture.test/page');

    // A YouTube preload must not use privileged injection to bypass this policy.
    const youtube = await loadedTab(manager, 'https://www.youtube.com/page');
    await checkScripts(youtube, false);
    assert.equal(await inspect(youtube.view.webContents, 'typeof window.__boldYouTubeProtection'), 'undefined');
    win.destroy();
    if (incognito) await profile.dispose();
    console.log(`PASS ${incognito ? 'private' : 'normal'}: persisted/initial policy, inline/external/frame/event scripts, Settings toggle, existing tabs, reopen, redirects, internal transitions, YouTube preload`);
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
