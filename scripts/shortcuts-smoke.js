'use strict';

// Real Electron keyboard input, production windows, preloads and toolbar.
// Windows stay hidden; profiles and website responses are isolated fixtures.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/shortcuts-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Shortcut smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const command = process.platform === 'darwin' ? 'meta' : 'control';

async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
function configure(ses) {
  ses.protocol.handle('https', () => new Response(`<!doctype html><title>Shortcut fixture</title>
    <body><input id="pageInput"></body>`, { headers: { 'content-type': 'text/html' } }));
}
async function ready(win) {
  await once(win.webContents, 'did-finish-load');
  const entry = windowEntryFor({ sender: win.webContents });
  await until(() => entry.tabManager.activeTab() && !entry.tabManager.activeTab().loading,
    'Initial tab did not load');
  return entry;
}
async function settled(manager) {
  await until(() => !manager.activeTab().loading, 'Shortcut destination did not load');
}
async function press(contents, keyCode, modifiers = [command], handled = true) {
  contents.focus();
  const input = once(contents, 'before-input-event', { signal: AbortSignal.timeout(4000) });
  contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  const [event] = await input;
  assert.equal(event.defaultPrevented, handled, `Unexpected cancellation for ${modifiers.join('+')}+${keyCode}`);
  if (!contents.isDestroyed()) contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}
async function checkAddressFocus(win, source) {
  await win.webContents.executeJavaScript('addressBar.blur(); addressBar.value = "https://fixture.test/selected"; true');
  await press(source, 'L');
  await until(() => win.webContents.executeJavaScript(`
    document.activeElement === addressBar && addressBar.selectionStart === 0 &&
    addressBar.selectionEnd === addressBar.value.length
  `), 'Ctrl/Cmd+L did not focus and select the address bar');
  // Hidden windows have no OS activation, so isFocused() is not a useful
  // assertion here. The renderer's actual focused element and selection
  // above verify the preload-to-toolbar path.
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = getNormalProfile(root);
  configure(normal.ses);
  normal.settings.set('homepage', 'https://fixture.test/');
  const keeper = createWindow({ show: false });
  const keeperEntry = await ready(keeper);
  const keeperOrder = [...keeperEntry.tabManager.order];

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    const entry = windowEntryFor({ sender: win.webContents });
    if (incognito) configure(entry.profile.ses);
    const { tabManager: manager } = await ready(win);
    const original = manager.activeTab();
    const page = original.view.webContents;
    await page.executeJavaScript('document.getElementById("pageInput").focus(); true');

    await checkAddressFocus(win, page);
    await checkAddressFocus(win, win.webContents);
    // Also exercise the narrow subscription independently of key routing.
    await win.webContents.executeJavaScript('addressBar.blur(); true');
    win.webContents.send('focus-address-bar');
    await until(() => win.webContents.executeJavaScript('document.activeElement === addressBar'),
      'Direct focus-address-bar message was not handled');

    await press(page, 'T');
    await until(() => manager.order.length === 2, 'Page Ctrl/Cmd+T did not create a tab');
    await settled(manager);
    const second = manager.activeTab();
    await press(second.view.webContents, 'Tab');
    assert.equal(manager.activeId, original.id);
    await press(page, 'Tab', [command, 'shift']);
    assert.equal(manager.activeId, second.id);
    await press(second.view.webContents, 'W');
    assert.equal(manager.order.length, 1);
    assert.equal(manager.activeId, original.id);
    await press(page, 'T', [command, 'shift']);
    assert.equal(manager.order.length, 2);
    await settled(manager);
    assert.equal(manager.activeTab().url, second.url);

    // Reload must target the page, without reloading the toolbar (which
    // would create another startup tab).
    manager.activateTab(original.id);
    const loaded = once(page, 'did-finish-load');
    await press(page, 'R');
    await loaded;
    assert.equal(manager.order.length, 2);

    // Verify DevTools shortcut dispatch and the target without opening a
    // visible detached DevTools window during this hidden smoke test.
    const devtools = [];
    manager.toggleDevTools = id => devtools.push(id);
    await press(page, 'F12', []);
    await press(page, 'I', [command, 'shift']);
    assert.deepEqual(devtools, [original.id, original.id]);

    // Page menu accelerators share the native page/toolbar shortcut handler.
    // The context-menu smoke exercises the actual actions; intercept here to
    // verify routing without opening save/print dialogs or additional tabs.
    const pageActions = [];
    const originalPageAction = manager.pageAction;
    manager.pageAction = (id, action) => pageActions.push({ id, action });
    await press(page, 'S');
    await press(win.webContents, 'P');
    await press(page, 'U');
    await press(page, 'Left', ['alt']);
    await press(page, 'Right', ['alt']);
    await press(page, 'R', ['alt', 'shift']);
    assert.deepEqual(pageActions, ['save', 'print', 'source', 'back', 'forward', 'reader']
      .map(action => ({ id: original.id, action })));
    manager.pageAction = originalPageAction;

    await press(page, ',');
    await until(() => manager.order.length === 3, 'Settings shortcut did not create a tab');
    await settled(manager);
    const internal = manager.activeTab();
    assert.equal(internal.view.webContents.getURL(), 'bold://settings/');
    await checkAddressFocus(win, internal.view.webContents);

    // View replacement must carry the shortcut listener to fresh contents.
    const oldContents = internal.view.webContents;
    manager.navigate(internal.id, 'https://fixture.test/replaced');
    await settled(manager);
    await until(() => oldContents.isDestroyed(), 'Replaced internal contents survived');
    const replacement = internal.view.webContents;
    await checkAddressFocus(win, replacement);
    await press(replacement, 'T');
    assert.equal(manager.order.length, 4);
    await settled(manager);

    // Toolbar dispatch still works, with no duplicate action on either path.
    await press(win.webContents, 'T');
    assert.equal(manager.order.length, 5);
    await settled(manager);
    await press(win.webContents, 'W');
    assert.equal(manager.order.length, 4);

    manager.activateTab(original.id);
    await page.executeJavaScript('document.getElementById("pageInput").focus(); true');
    await press(page, 'L');
    await page.executeJavaScript('document.getElementById("pageInput").focus(); true');
    // Hidden windows cannot verify OS-to-DOM text delivery. Verify at the
    // native interception point that ordinary and unrelated input is not
    // cancelled, while every handled shortcut above is cancelled.
    await press(page, 'x', [], false);
    await press(page, 'T', [command, 'alt'], false);
    assert.equal(manager.order.length, 4, 'Alt-modified key accidentally triggered a shortcut');
    assert.deepEqual(keeperEntry.tabManager.order, keeperOrder, 'Shortcut affected a different window');

    const contents = [...manager.tabs.values()].map(tab => tab.view.webContents);
    win.destroy();
    await until(() => contents.every(wc => wc.isDestroyed()), 'Window teardown left shortcut contents alive');
    if (incognito) await entry.profile.dispose();
    console.log(`PASS ${incognito ? 'private' : 'normal'}: native page/toolbar shortcuts, focus/select bridge, tabs, reload, DevTools dispatch, internal/replacement views, cancellation, unhandled input and window isolation`);
  }
  keeper.destroy();
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
