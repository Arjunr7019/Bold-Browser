'use strict';

// Exercise production WebContentsView right clicks with isolated local pages.
// Intercept native popups/dialogs so this check never opens a visible window.
const { app, Menu, dialog } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');
const { runPageAction } = require('../src/main/pageContextMenu');

const root = path.join(__dirname, '../build/adblock-smoke/context-menu-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Context menu smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = getNormalProfile(root);
  const fixture = `<!doctype html><title>Page actions fixture</title>
    <nav>Navigation should not appear in reader</nav><article><h1>Article heading</h1>
    <p>${'Useful article text. '.repeat(25)}</p><p>&lt;script&gt;untrusted markup&lt;/script&gt;</p>
    <script>window.websiteScript = true;</script></article><input id="field" value="editable">`;
  normal.ses.protocol.handle('https', () => new Response(fixture, { headers: { 'content-type': 'text/html' } }));
  normal.settings.set('homepage', 'https://fixture.test/first');

  let shownMenu;
  const originalPopup = Menu.prototype.popup;
  Menu.prototype.popup = function(options) { shownMenu = { menu: this, options }; };
  const messages = [];
  dialog.showMessageBox = async (_win, options) => {
    messages.push(options);
    return { response: options.cancelId ?? 0 };
  };
  const win = createWindow({ show: false });
  await once(win.webContents, 'did-finish-load');
  const { tabManager: manager } = windowEntryFor({ sender: win.webContents });
  await until(() => manager.activeTab() && !manager.activeTab().loading, 'Initial page did not load');
  const tab = manager.activeTab();
  const contents = tab.view.webContents;

  // Hidden Windows views cannot receive OS mouse focus. Dispatch Electron's
  // event shape to exercise the real listener, native menu and action targets.
  const params = { x: 400, y: 200, isEditable: false, selectionText: '', linkURL: '', editFlags: {} };
  contents.emit('context-menu', {}, params);
  assert.equal(shownMenu.options.window, win);
  assert.deepEqual(shownMenu.menu.items.filter(item => item.type !== 'separator').map(item => item.label), [
    'Back', 'Forward', 'Reload', 'Save as…', 'Print…', 'Cast…', 'Open in reading mode', 'View page source', 'Inspect',
  ]);
  assert.equal(shownMenu.menu.items[0].enabled, false);
  assert.equal(shownMenu.menu.items[1].enabled, false);
  assert.equal(params.x, 400);
  assert.equal(params.y, 200);
  console.log('PASS context-menu handler: all nine requested native items, grouping, disabled history and owning window');

  let loaded = once(contents, 'did-finish-load');
  manager.navigate(tab.id, 'https://fixture.test/second');
  await loaded;
  contents.emit('context-menu', {}, params);
  assert.equal(shownMenu.menu.items[0].enabled, true);
  loaded = once(contents, 'did-finish-load');
  await shownMenu.menu.items[0].click();
  await loaded;
  assert.equal(contents.getURL(), 'https://fixture.test/first');
  contents.emit('context-menu', {}, params);
  assert.equal(shownMenu.menu.items[1].enabled, true);
  loaded = once(contents, 'did-finish-load');
  await shownMenu.menu.items[1].click();
  await loaded;
  assert.equal(contents.getURL(), 'https://fixture.test/second');
  loaded = once(contents, 'did-finish-load');
  await runPageAction(manager, tab, 'reload');
  await loaded;
  console.log('PASS Back, Forward and Reload operate on the clicked page');

  await fs.mkdir(root, { recursive: true });
  const savedPath = path.join(root, 'saved-page.mhtml');
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: savedPath });
  await runPageAction(manager, tab, 'save');
  assert.match(await fs.readFile(savedPath, 'utf8'), /Useful article text/);
  const htmlPath = path.join(root, 'saved-page.html');
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: htmlPath });
  await runPageAction(manager, tab, 'save');
  assert.match(await fs.readFile(htmlPath, 'utf8'), /Useful article text/);
  dialog.showSaveDialog = async () => ({ canceled: true });
  await runPageAction(manager, tab, 'save');
  let printOptions;
  contents.print = (options, callback) => { printOptions = options; callback(false, 'cancelled'); };
  await runPageAction(manager, tab, 'print');
  assert.equal(printOptions.silent, false);
  console.log('PASS Save as writes real complete HTML and MHTML; cancellation and native print dispatch');

  let inspected;
  contents.openDevTools = options => { assert.equal(options.mode, 'detach'); };
  contents.inspectElement = (x, y) => { inspected = { x, y }; };
  await runPageAction(manager, tab, 'inspect', params);
  assert.deepEqual(inspected, { x: 400, y: 200 });

  // Create another active tab: menu callbacks must retain their original target.
  contents.emit('context-menu', {}, params);
  const sourceItem = shownMenu.menu.items.find(item => item.label === 'View page source');
  const other = manager.createTab('https://fixture.test/other');
  await until(() => !other.loading, 'Other tab did not load');
  await sourceItem.click();
  await until(() => manager.activeTab().url.startsWith('view-source:'), 'Source tab was not created');
  const source = manager.activeTab();
  assert.equal(source.url, 'view-source:https://fixture.test/second');
  await until(() => !source.loading, 'Source page did not load');
  assert.equal(source._errorPageUrl, null);
  assert.match(await source.view.webContents.executeJavaScript('document.body.innerText'), /<article>/);
  console.log('PASS source loads real HTML for the clicked tab; Inspect uses right-click coordinates');

  await runPageAction(manager, tab, 'reader');
  const reader = manager.activeTab();
  reader.view.webContents.setBackgroundThrottling(false);
  await until(() => !reader.loading, 'Reader did not load');
  const result = await reader.view.webContents.executeJavaScript(`({
    text: document.body.innerText, scripts: document.scripts.length,
    title: document.title, link: document.querySelector('a').href,
    csp: document.querySelector('[http-equiv]').content,
    width: document.documentElement.scrollWidth, viewport: innerWidth
  })`);
  assert.match(result.text, /Useful article text/);
  assert.doesNotMatch(result.text, /Navigation should not appear/);
  assert.match(result.text, /<script>untrusted markup<\/script>/);
  assert.equal(result.scripts, 0);
  assert.equal(result.link, 'https://fixture.test/second');
  assert.match(result.title, /Reading mode/);
  assert.match(result.title, /Article heading/);
  assert.match(result.csp, /default-src 'none'/);
  assert.ok(result.width <= result.viewport);
  await pause(150);
  await fs.writeFile(path.join(root, 'reader.png'), (await reader.view.webContents.capturePage()).toPNG());
  console.log('PASS reading mode: extracted article, navigation removed, escaped markup, CSP, original link, readable layout');

  // A narrow dark window exercises the same reading document's alternate theme
  // and layout, without changing the user's real profile or showing a window.
  normal.settings.set('theme', 'dark');
  win.setContentSize(480, 720);
  await runPageAction(manager, tab, 'reader');
  const darkReader = manager.activeTab();
  darkReader.view.webContents.setBackgroundThrottling(false);
  await until(() => !darkReader.loading, 'Dark reader did not load');
  const dark = await darkReader.view.webContents.executeJavaScript(`({
    background: getComputedStyle(document.body).backgroundColor,
    width: document.documentElement.scrollWidth, viewport: innerWidth
  })`);
  assert.equal(dark.background, 'rgb(30, 31, 34)');
  assert.ok(dark.width <= dark.viewport);
  await pause(150);
  await fs.writeFile(path.join(root, 'reader-dark-narrow.png'), (await darkReader.view.webContents.capturePage()).toPNG());
  console.log('PASS dark reading mode fits a narrow window');

  // Probe the shipped Chromium build instead of assuming it has Chrome's Cast UI.
  await runPageAction(manager, tab, 'cast');
  assert.ok(messages.some(message => /Cast|Casting|device/.test(message.message)), 'Cast did not report availability');
  assert.equal(contents.debugger.isAttached(), false);
  console.log('PASS Cast reports actual runtime support and cleans up its debugger:', messages.at(-1).message);

  const originalCount = manager.order.length;
  manager.closeTab(tab.id);
  await sourceItem.click();
  assert.equal(manager.order.length, originalCount - 1, 'Stale menu operated after the tab closed');
  assert.equal(contents.listenerCount('context-menu'), 0);
  console.log('PASS stale menu callbacks and event listeners are cleaned up on close');
  console.log('Reader screenshot:', path.join(root, 'reader.png'));
  Menu.prototype.popup = originalPopup;
  win.destroy();
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
