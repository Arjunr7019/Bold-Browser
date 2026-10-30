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
const backgroundChanges = new WeakMap();
const setBackgroundColor = WebContentsView.prototype.setBackgroundColor;
WebContentsView.prototype.setBackgroundColor = function (color) {
  backgrounds.set(this, color.toLowerCase());
  if (!backgroundChanges.has(this)) backgroundChanges.set(this, []);
  backgroundChanges.get(this).push(color.toLowerCase());
  return setBackgroundColor.call(this, color);
};
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');
const { DEFAULT_NEW_TAB_URL } = require('../src/main/tabManager');

const baseline = process.argv.includes('--baseline');
const navigationBaseline = process.argv.includes('--navigation-baseline');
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
const page = (dark = false) => new Response(`<!doctype html><html style="background:${dark ? '#23252b' : 'white'}"><title>Authored website</title>
<body style="background:${dark ? '#23252b;color:white' : 'white;color:black'}">
<h1>${dark ? 'Search results' : 'Website content'}</h1>
<a id="result" href="https://result.test/article">Open result</a></body></html>`, {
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
async function finishPage(tab, pending, dark = false) {
  const contents = tab.view.webContents;
  const loaded = once(contents, 'did-finish-load');
  for (const resolve of pending.values()) resolve(page(dark));
  pending.clear();
  await loaded;
  assert.equal(await contents.executeJavaScript("getComputedStyle(document.body).backgroundColor"), dark ? 'rgb(35, 37, 43)' : 'rgb(255, 255, 255)');
  await until(() => backgrounds.get(tab.view) === (dark ? '#23252b' : '#ffffff'), 'Native canvas did not follow the rendered page background');
}

async function navigation(tab, pending, theme, label, target, trigger) {
  const contents = tab.view.webContents;
  const changeStart = backgroundChanges.get(tab.view).length;
  let start;
  const record = details => {
    if (details.isMainFrame && !details.isSameDocument && !start) {
      start = { url: details.url, background: backgrounds.get(tab.view) };
    }
  };
  contents.on('did-start-navigation', record);
  try {
    await trigger();
    await until(() => start, `${label} did not start`);
    console.log(`${navigationBaseline ? 'BASELINE' : 'EARLY'} ${label}: ${JSON.stringify(start)}`);
    if (!navigationBaseline) {
      const cached = ['Back to search', 'Forward to result', 'result reload'].includes(label);
      assert.equal(start.background, cached ? '#23252b' : theme === 'dark' ? '#1e1f22' : '#ffffff', `${label} must use the known destination color when available`);
    }
    // A history entry may restore directly from Chromium's back/forward cache.
    await until(() => pending.has(target) || (!tab.loading && contents.getURL() === target), `${label} did not request or restore its destination`);
    if (pending.has(target)) await finishPage(tab, pending, true);
    await until(() => !tab.loading && contents.getURL() === target, `${label} did not finish`);
    assert.equal(contents, tab.view.webContents, 'Website navigation must keep the same tab contents');
    assert.equal(await contents.executeJavaScript('getComputedStyle(document.body).backgroundColor'), 'rgb(35, 37, 43)', 'Authored dark page colors must survive navigation');
    await until(() => backgrounds.get(tab.view) === '#23252b', 'Completed dark pages must retain their actual canvas color');
    if (theme === 'dark' || ['Back to search', 'Forward to result', 'result reload'].includes(label)) {
      assert.ok(!backgroundChanges.get(tab.view).slice(changeStart).includes('#ffffff'), `${label} must not switch to white after load completion`);
    }
  } finally {
    contents.removeListener('did-start-navigation', record);
  }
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

      const search = 'https://search.test/results?q=browser';
      const resultUrl = 'https://result.test/article';
      const command = method => win.webContents.executeJavaScript(`window.boldBrowser.${method}(${JSON.stringify(tab.id)})`);
      await navigation(tab, pending, theme, 'search navigation', search,
        () => win.webContents.executeJavaScript(`window.boldBrowser.navigate(${JSON.stringify(tab.id)}, ${JSON.stringify(search)})`));
      await navigation(tab, pending, theme, 'clicked search result', resultUrl,
        () => tab.view.webContents.executeJavaScript("document.getElementById('result').click(); true", true));
      await navigation(tab, pending, theme, 'Back to search', search, () => command('goBack'));
      if (navigationBaseline) { clearTimeout(deadline); app.exit(0); return; }
      await navigation(tab, pending, theme, 'Forward to result', resultUrl, () => command('goForward'));
      await navigation(tab, pending, theme, 'result reload', resultUrl, () => command('reload'));

      // Theme changes made by the website after load must update the remembered
      // canvas too, without replacing the page's CSS with browser theme rules.
      await tab.view.webContents.executeJavaScript("document.documentElement.style.backgroundColor = '#10151a'; document.body.style.backgroundColor = '#10151a'; true");
      await until(() => backgrounds.get(tab.view) === '#10151a', 'Dynamic page theme was not observed');
      await tab.view.webContents.executeJavaScript("document.documentElement.style.backgroundColor = '#23252b'; document.body.style.backgroundColor = '#23252b'; true");
      await until(() => backgrounds.get(tab.view) === '#23252b', 'Restored page theme was not observed');

      // Fragment and child-frame navigation must not darken a completed page.
      const inPage = once(tab.view.webContents, 'did-navigate-in-page');
      await tab.view.webContents.executeJavaScript("location.hash = 'section'; true");
      await inPage;
      assert.equal(backgrounds.get(tab.view), '#23252b');
      const frameLoaded = tab.view.webContents.executeJavaScript(`new Promise(resolve => {
        const frame = document.createElement('iframe'); frame.src = 'https://frame.test/child';
        frame.onload = () => resolve(true); document.body.appendChild(frame);
      })`);
      await until(() => pending.has('https://frame.test/child'), 'Child frame did not request');
      assert.equal(backgrounds.get(tab.view), '#23252b', 'Child-frame requests must not change the main canvas');
      pending.get('https://frame.test/child')(page());
      pending.delete('https://frame.test/child');
      await frameLoaded;
      const child = tab.view.webContents.mainFrame.frames.find(frame => frame.url === 'https://frame.test/child');
      assert.ok(child);
      tab.view.webContents.emit('ipc-message', { senderFrame: child }, 'page:background', { url: child.url, color: '#ff0000' });
      tab.view.webContents.emit('ipc-message', { senderFrame: tab.view.webContents.mainFrame }, 'page:background', { url: 'https://other.test/', color: '#ff0000' });
      assert.equal(backgrounds.get(tab.view), '#23252b', 'Child-frame and mismatched-URL reports must be ignored');

      // A cancelled navigation has no did-finish-load; its current page still
      // needs its usual canvas restored when loading stops.
      await win.webContents.executeJavaScript(`window.boldBrowser.navigate(${JSON.stringify(tab.id)}, 'https://stopped.test/pending')`);
      await until(() => pending.has('https://stopped.test/pending'), 'Cancellable navigation did not request');
      await command('stop');
      await until(() => !tab.loading, 'Cancelled navigation did not settle');
      assert.equal(backgrounds.get(tab.view), '#23252b', 'Stopping must restore the committed page color');
      for (const resolve of pending.values()) resolve(page());
      pending.clear();
      // A page that relies on the normal white canvas must retain readable text.
      const loaded = once(tab.view.webContents, 'did-finish-load');
      manager.navigate(tab.id, 'https://fixture.test/transparent');
      await until(() => pending.has('https://fixture.test/transparent'), 'Transparent fixture did not request');
      pending.get('https://fixture.test/transparent')(new Response('<!doctype html><title>Default colors</title><body>Black text</body>', {
        headers: { 'content-type': 'text/html' },
      }));
      pending.clear();
      await loaded;
      await until(() => backgrounds.get(tab.view) === '#ffffff', 'Transparent light pages need the normal white canvas');
      assert.equal(await tab.view.webContents.executeJavaScript('getComputedStyle(document.body).color'), 'rgb(0, 0, 0)');
    }
    // A page may apply its dark theme from DOMContentLoaded. Its initial
    // transparent styles must not insert a white reset before that handler runs.
    profile.settings.set('theme', 'dark');
    const lateTheme = manager.createTab('https://late-theme.test/');
    await until(() => pending.has('https://late-theme.test/'), 'Late theme fixture did not request');
    const lateLoaded = once(lateTheme.view.webContents, 'did-finish-load');
    pending.get('https://late-theme.test/')(new Response(`<!doctype html><title>Late theme</title>
      <script>document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.backgroundColor = '#191d23';
        document.body.style.backgroundColor = '#191d23'; document.body.style.color = 'white';
      });</script><body>Dark search results</body>`, { headers: { 'content-type': 'text/html' } }));
    pending.delete('https://late-theme.test/');
    await lateLoaded;
    await until(() => backgrounds.get(lateTheme.view) === '#191d23', 'DOMContentLoaded page theme was not applied');
    assert.ok(!backgroundChanges.get(lateTheme.view).includes('#ffffff'), 'Page theme initialization must not insert a white frame');
    profile.settings.set('theme', 'light');

    // Read-only preload color reporting must still work while website scripts
    // are disabled; it must not require injecting script into the main world.
    profile.settings.set('javascriptEnabled', false);
    const disabled = manager.createTab('https://disabled.test/');
    assert.equal(disabled.view.webContents.getLastWebPreferences().javascript, false);
    await until(() => pending.has('https://disabled.test/'), 'Disabled-script fixture did not request');
    const disabledLoaded = once(disabled.view.webContents, 'did-finish-load');
    pending.get('https://disabled.test/')(page(true));
    pending.delete('https://disabled.test/');
    await disabledLoaded;
    await until(() => backgrounds.get(disabled.view) === '#23252b', 'Disabled-script page background did not reach the native view');
    const localLoaded = once(disabled.view.webContents, 'did-finish-load');
    await disabled.view.webContents.loadURL('data:text/html,<h1>Readable local document</h1>');
    await localLoaded;
    assert.equal(backgrounds.get(disabled.view), '#ffffff', 'Local/error documents must retain their readable canvas');
    profile.settings.set('javascriptEnabled', true);
    if (incognito) assert.equal(normal.settings.get('theme'), 'light', 'Private changes must not affect the normal profile');
    win.destroy();
    if (incognito) await profile.dispose();
    console.log(`PASS ${incognito ? 'private' : 'normal'}: startup and history colors before/after load, no white reset, dynamic themes, frame isolation, cancellation, light pages and disabled website scripts`);
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
