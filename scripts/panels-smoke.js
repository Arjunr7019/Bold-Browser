'use strict';

// Exercise production windows, renderer controls, IPC and native view bounds.
// Hidden windows isolate the test from the desktop; input targets the toolbar
// webContents directly, so this does not claim OS-level pointer hit testing.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/panels-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Panel smoke test timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
function configure(ses) {
  ses.protocol.handle('https', () => new Response('<!doctype html><title>Panel fixture</title><body>Ordinary web content</body>', {
    headers: { 'content-type': 'text/html' },
  }));
}
async function click(win, id) {
  const point = await win.webContents.executeJavaScript(`(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
}
async function assertPanel(entry, id) {
  const { win, tabManager } = entry;
  await until(async () => {
    const rect = await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      const r = el.getBoundingClientRect();
      return { hidden: el.classList.contains('hidden'), bottom: r.bottom, right: r.right, height: r.height };
    })()`);
    const bounds = tabManager.activeTab().view.getBounds();
    return !rect.hidden && rect.height > 0 && bounds.y >= Math.ceil(rect.bottom) &&
      bounds.y <= win.getContentBounds().height && rect.right <= win.getContentBounds().width;
  }, `${id} overlaps the native view or lies outside the window`);
  const bounds = tabManager.activeTab().view.getBounds();
  assert.equal(bounds.y + bounds.height, win.getContentBounds().height);
}
async function assertRestored(entry) {
  await until(() => entry.tabManager.activeTab().view.getBounds().y === 76, 'Normal tab bounds were not restored');
}
async function request(tab) {
  await tab.view.webContents.executeJavaScript('window.permissionResult = "pending"; void Notification.requestPermission().then(value => window.permissionResult = value); true', true);
}
async function loadedTab(manager, url, options) {
  const tab = manager.createTab(url, options);
  await once(tab.view.webContents, 'did-finish-load');
  return tab;
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  const normal = getNormalProfile(root);
  configure(normal.ses);
  normal.settings.set('homepage', 'https://fixture.test/');
  const keeper = createWindow({ show: false });
  await once(keeper.webContents, 'did-finish-load');
  const keeperEntry = windowEntryFor({ sender: keeper.webContents });

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    const entry = windowEntryFor({ sender: win.webContents });
    const manager = entry.tabManager;
    if (incognito) configure(entry.profile.ses);
    await once(win.webContents, 'did-finish-load');
    if (manager.activeTab().view.webContents.isLoading()) await once(manager.activeTab().view.webContents, 'did-finish-load');
    await assertRestored(entry);

    await click(win, 'btnShields');
    await assertPanel(entry, 'shieldsPanel');
    await click(win, 'chkSiteEnabled');
    await until(() => win.webContents.executeJavaScript('window.boldBrowser.getAdBlockState().then(state => !state.siteEnabled)'), 'Shields checkbox did not change site policy');
    const oldY = manager.activeTab().view.getBounds().y;
    await win.webContents.executeJavaScript('shieldsUpdateStatus.textContent = "Long filter update status ".repeat(30)');
    await until(() => manager.activeTab().view.getBounds().y > oldY, 'Panel growth did not resize the native view');
    await assertPanel(entry, 'shieldsPanel');
    win.setContentSize(480, 300);
    await assertPanel(entry, 'shieldsPanel');
    await win.webContents.executeJavaScript('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
    await assertRestored(entry);
    win.setContentSize(1000, 700);

    await click(win, 'btnShields');
    await assertPanel(entry, 'shieldsPanel');
    const first = await loadedTab(manager, 'https://first.test/');
    await assertPanel(entry, 'shieldsPanel'); // Newly attached native view inherits the reservation.
    const second = await loadedTab(manager, 'https://second.test/', { activate: false });
    await request(first);
    await assertPanel(entry, 'permissionPanel');
    await request(second);
    await until(() => win.webContents.executeJavaScript('permissionQueue.length === 1'), 'Second permission was not queued');
    const firstRequestId = await win.webContents.executeJavaScript('currentPermissionRequest.id');
    assert.equal(await keeper.webContents.executeJavaScript(
      `window.boldBrowser.respondPermission(${JSON.stringify(firstRequestId)}, "granted", true)`), false,
    'Another window cannot answer the pending prompt');
    assert.equal(await win.webContents.executeJavaScript('btnShields.disabled && shieldsPanel.classList.contains("hidden")'), true);
    await click(win, 'btnPermissionBlock');
    await until(() => first.view.webContents.executeJavaScript('window.permissionResult === "denied"'), 'Block did not reach requesting page');
    await assertPanel(entry, 'permissionPanel');
    await click(win, 'permissionRemember');
    await click(win, 'btnPermissionAllow');
    await until(() => second.view.webContents.executeJavaScript('window.permissionResult === "granted"'), 'Allow did not reach requesting page');
    assert.equal(entry.profile.permissions.get('https://second.test', 'notifications'), 'granted');
    await assertRestored(entry);
    assert.equal(await win.webContents.executeJavaScript('btnShields.disabled'), false);

    const cancelled = await loadedTab(manager, 'https://cancel.test/');
    await request(cancelled);
    await assertPanel(entry, 'permissionPanel');
    manager.navigate(cancelled.id, 'https://cancel.test/away');
    await once(cancelled.view.webContents, 'did-finish-load');
    await assertRestored(entry);
    assert.equal(await win.webContents.executeJavaScript('currentPermissionRequest === null'), true);

    const visible = await loadedTab(manager, 'https://visible-prompt.test/');
    const queued = await loadedTab(manager, 'https://queued-prompt.test/', { activate: false });
    await request(visible);
    await assertPanel(entry, 'permissionPanel');
    const visibleId = await win.webContents.executeJavaScript('currentPermissionRequest.id');
    await request(queued);
    await until(() => win.webContents.executeJavaScript('permissionQueue.length === 1'), 'Prompt was not queued');
    const queuedId = await win.webContents.executeJavaScript('permissionQueue[0].id');
    manager.closeTab(queued.id);
    await until(() => win.webContents.executeJavaScript('permissionQueue.length === 0'), 'Closed tab left a stale queued prompt');
    assert.equal(await win.webContents.executeJavaScript('currentPermissionRequest.id'), visibleId);
    assert.equal(await win.webContents.executeJavaScript(
      `window.boldBrowser.respondPermission(${JSON.stringify(queuedId)}, "granted", true)`), false);
    assert.equal(entry.profile.permissions.get('https://queued-prompt.test', 'notifications'), null);
    manager.closeTab(visible.id);
    await until(() => win.webContents.executeJavaScript('currentPermissionRequest === null'), 'Closed tab left a stale visible prompt');
    await assertRestored(entry);

    // Invalid reports cannot move or corrupt the native view.
    for (const bottom of [-1, NaN, Infinity, '300', null]) {
      await win.webContents.executeJavaScript(`window.boldBrowser.setPanelBottom(${String(bottom === '300' ? '"300"' : bottom)})`);
      await assertRestored(entry);
    }
    await assertRestored(keeperEntry); // Layout state belongs to one window.
    await click(win, 'btnShields');
    await assertPanel(entry, 'shieldsPanel');
    manager.navigate(cancelled.id, 'bold://settings'); // Replacement native view also inherits it.
    await once(cancelled.view.webContents, 'did-finish-load');
    await assertPanel(entry, 'shieldsPanel');
    const reloadPending = await loadedTab(manager, 'https://toolbar-reload.test/');
    await request(reloadPending);
    await assertPanel(entry, 'permissionPanel');
    const reloadId = await win.webContents.executeJavaScript('currentPermissionRequest.id');
    const reloaded = once(win.webContents, 'did-finish-load');
    win.webContents.reload();
    await reloaded;
    await until(() => reloadPending.view.webContents.executeJavaScript('window.permissionResult === "denied"'),
      'Toolbar reload left its native permission request unanswered');
    assert.equal(await win.webContents.executeJavaScript('currentPermissionRequest === null && permissionQueue.length === 0'), true);
    assert.equal(await win.webContents.executeJavaScript(
      `window.boldBrowser.respondPermission(${JSON.stringify(reloadId)}, "granted", true)`), false);
    await assertRestored(entry);
    win.destroy();
    console.log(`PASS ${incognito ? 'private' : 'normal'}: Shields input, dynamic bounds, resize, tab replacement, Allow/Block, permission queue, cancellation and reload`);
  }
  keeper.destroy();
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
