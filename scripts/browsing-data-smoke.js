'use strict';

// Real storage, production IPC and Settings UI; hidden windows and fixture profiles.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');

const root = path.join(__dirname, '../build/adblock-smoke/browsing-data-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Browsing data smoke timed out'); app.exit(1); }, 60000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}

// Loopback HTTP is a secure context for service workers, with no external network.
const server = http.createServer((request, response) => {
  if (request.url === '/worker.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' });
    response.end("self.addEventListener('install', () => self.skipWaiting());");
  } else {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Storage fixture</title><body>Storage fixture</body>');
  }
});

async function seed(contents) {
  await contents.executeJavaScript(`(async () => {
    document.cookie = 'marker=retained; path=/';
    localStorage.setItem('marker', 'retained');
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('marker', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('values');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('values', 'readwrite');
        transaction.objectStore('values').put('retained', 'marker');
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    });
    const cache = await caches.open('marker');
    await cache.put('/marker', new Response('retained'));
    await navigator.serviceWorker.register('/worker.js');
    await navigator.serviceWorker.ready;
  })()`);
}

async function state(contents) {
  return contents.executeJavaScript(`(async () => ({
    cookie: document.cookie,
    localStorage: localStorage.getItem('marker'),
    databases: (await indexedDB.databases()).map(db => db.name),
    caches: await caches.keys(),
    workers: (await navigator.serviceWorker.getRegistrations()).length,
  }))()`);
}
const retained = { cookie: 'marker=retained', localStorage: 'retained', databases: ['marker'], caches: ['marker'], workers: 1 };
const cleared = { cookie: '', localStorage: null, databases: [], caches: [], workers: 0 };

async function clearFromSettings(contents, options) {
  return contents.executeJavaScript(`window.boldInternal.clearBrowsingData(${JSON.stringify(options)})`);
}
async function clickClear(contents) {
  await contents.executeJavaScript(`
    document.getElementById('clearHistoryChk').checked = true;
    document.getElementById('clearCacheChk').checked = true;
    document.getElementById('clearCookiesChk').checked = true;
    document.getElementById('btnClearData').click(); true;
  `);
  await until(() => contents.executeJavaScript("!document.getElementById('btnClearData').disabled"),
    'Clear data button did not finish');
  return contents.executeJavaScript("document.getElementById('clearDataStatus').textContent");
}

app.whenReady().then(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const normal = getNormalProfile(root);
  normal.settings.set('homepage', url);
  registerIpcHandlers();

  // A separate session's markers must survive every clearing operation.
  const controlSession = session.fromPartition('browsing-data-control');
  const control = new BrowserWindow({ show: false, webPreferences: { session: controlSession } });
  await control.loadURL(url);
  await seed(control.webContents);
  assert.deepEqual(await state(control.webContents), retained);

  for (const incognito of [false, true]) {
    const win = createWindow({ incognito, show: false });
    const { profile, tabManager: manager } = windowEntryFor({ sender: win.webContents });
    profile.settings.set('homepage', url);
    await until(() => manager.activeTab() && !manager.activeTab().loading, 'Initial tab did not load');
    const site = manager.activeTab().view.webContents;
    await seed(site);
    assert.deepEqual(await state(site), retained);

    const settingsTab = manager.createTab('bold://settings');
    await once(settingsTab.view.webContents, 'did-finish-load');
    const settings = settingsTab.view.webContents;
    const historyBefore = profile.history.all().slice();

    for (const cache of [false, true]) {
      assert.deepEqual(await clearFromSettings(settings, { history: false, cache, cookies: false }), { ok: true });
      assert.deepEqual(await state(site), retained, 'Unselected site data must survive, including when clearing HTTP cache');
    }
    assert.deepEqual(await clearFromSettings(settings, { history: false, cache: false, cookies: true }), { ok: true });
    assert.deepEqual(await state(site), cleared, 'Site stores must clear in the existing open page');
    assert.deepEqual(profile.history.all(), historyBefore, 'Unselected history must survive');
    await site.reload();
    await until(() => !site.isLoading(), 'Fixture reload did not finish');
    assert.deepEqual(await state(site), cleared, 'Site stores must remain cleared after reload');

    // Inject synchronous history and asynchronous storage/cache failures. Each
    // selected category must still be attempted, and Settings must report failure.
    for (const failed of ['history', 'storage', 'cache']) {
      await seed(site);
      const calls = [];
      const operations = [
        [profile.history, 'clear', 'history', 'browsing history'],
        [profile.ses, 'clearStorageData', 'storage', 'cookies and site data'],
        [profile.ses, 'clearCache', 'cache', 'cached files'],
      ];
      const originals = operations.map(([target, method]) => target[method]);
      try {
        operations.forEach(([target, method, category], index) => {
          target[method] = function (...args) {
            calls.push(category);
            if (category === failed) {
              if (category === 'history') throw new Error('Fixture failure');
              return Promise.reject(new Error('Fixture failure'));
            }
            return originals[index].apply(this, args);
          };
        });
        const result = await clearFromSettings(settings, { history: true, cache: true, cookies: true });
        assert.equal(result.ok, false);
        assert.ok(result.error.includes(operations.find(operation => operation[2] === failed)[3]));
        assert.deepEqual(calls, ['history', 'storage', 'cache']);
        assert.deepEqual(await state(site), failed === 'storage' ? retained : cleared);
        const status = await clickClear(settings);
        assert.equal(status, result.error, 'Settings must show the partial failure rather than Done');
      } finally {
        operations.forEach(([target, method], index) => { target[method] = originals[index]; });
      }
    }

    assert.equal(await clickClear(settings), 'Done.');
    assert.deepEqual(await state(site), cleared);
    assert.deepEqual(await state(control.webContents), retained, 'Other sessions must remain untouched');
    win.destroy();
    if (incognito) await profile.dispose();
    console.log(`PASS ${incognito ? 'private' : 'normal'}: cookie/localStorage/IndexedDB/Cache Storage/service worker clearing, selection, session isolation, partial failures and Settings status`);
  }
  control.destroy();
  await controlSession.clearStorageData();
  server.close();
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); server.close(); app.exit(1); });
