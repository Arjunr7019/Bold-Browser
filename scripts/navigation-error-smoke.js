'use strict';

const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const { TabManager } = require('../src/main/tabManager');

app.setPath('userData', path.join(__dirname, '../build/adblock-smoke/navigation-error-' + Date.now()));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'BackForwardCache');
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Navigation error smoke timed out'); app.exit(1); }, 30000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await pause(20);
  }
  throw new Error(message);
}

app.whenReady().then(async () => {
  const ses = session.fromPartition('navigation-error');
  let online = false;
  let attempts = 0;
  const first = 'https://fixture.test/first';
  const failed = 'https://fixture.test/offline';
  const second = 'https://fixture.test/second-offline';
  const redirect = 'https://fixture.test/redirect';
  ses.protocol.handle('https', request => {
    if (request.url === redirect) return Response.redirect(second);
    if ([failed, second].includes(request.url)) {
      attempts++;
      if (!online) return Response.error();
    }
    return new Response('<!doctype html><title>Working page</title><body>Connected', {
      headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
    });
  });
  const history = [], updates = [];
  const win = new BrowserWindow({ show: false });
  const manager = new TabManager(win, {
    ses, persistent: true, settings: { get: (_key, fallback) => fallback },
    history: { add: url => history.push(url) },
  }, { onTabUpdate: state => updates.push(state.tabs.map(tab => tab.url)) });
  const tab = manager.createTab(first);
  const wc = tab.view.webContents;
  const ready = destination => until(() => !tab.loading && !wc.isLoading() && tab.url === destination,
    'Tab did not finish loading ' + destination);
  const errorReady = destination => until(() => !tab.loading && !wc.isLoading() && tab.url === destination &&
    wc.getURL().startsWith('data:text/html,'), 'Error document did not load for ' + destination);
  await ready(first);
  manager.navigate(tab.id, failed);
  await errorReady(failed);
  const firstError = wc.getURL();
  assert.equal(manager.serialize().tabs[0].url, failed);
  assert.equal(manager.serializeSession().tabs[0].url, failed);
  assert.deepEqual(history, [first]);

  // Retrying while still offline must keep the same address and retry target.
  const beforeRetry = attempts;
  manager.reload(tab.id);
  await until(() => attempts > beforeRetry, 'Reload did not retry the network destination');
  await errorReady(failed);
  assert.deepEqual(history, [first]);

  // Record a distinct error document after a redirect, then revisit the older
  // error through native history rather than invoking the fail handler again.
  // Chromium also stores the failed network entries, so select the generated
  // documents explicitly when traversing back and forward.
  manager.navigate(tab.id, redirect);
  await errorReady(second);
  const secondError = wc.getURL();
  const entries = wc.navigationHistory.getAllEntries();
  const firstIndex = entries.findIndex(entry => entry.url === firstError);
  const secondIndex = entries.findIndex(entry => entry.url === secondError);
  assert.ok(firstIndex >= 0 && secondIndex > firstIndex);
  wc.navigationHistory.goToIndex(firstIndex);
  await errorReady(failed);
  wc.navigationHistory.goToIndex(secondIndex);
  await errorReady(second);
  assert.ok(updates.flat().every(url => !url.startsWith('data:')), 'Generated error leaked into toolbar state');
  assert.deepEqual(history, [first]);

  online = true;
  manager.reload(tab.id);
  await ready(second);
  assert.equal(wc.getURL(), second);
  assert.deepEqual(history, [first, second]);
  const loaded = new Promise(resolve => wc.once('did-stop-loading', resolve));
  manager.reload(tab.id);
  await loaded;
  assert.equal(wc.getURL(), second);

  // Leaving an error for an internal page replaces its WebContents and must
  // discard the previous view's error state.
  online = false;
  manager.navigate(tab.id, failed);
  await errorReady(failed);
  manager.navigate(tab.id, 'bold://settings/');
  assert.equal(tab._errorPageUrl, null);
  manager.navigate(tab.id, first);
  await until(() => !tab.loading && tab.url === first && tab.view.webContents.getURL() === first,
    'Replacement view retained error state');
  manager.dispose();
  win.destroy();
  clearTimeout(deadline);
  console.log('PASS navigation errors: address, history, session URL, offline retry, redirect, Back/Forward, recovery and view replacement');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
