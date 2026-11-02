'use strict';

// Run the real package entry in separate processes to verify disk persistence,
// native quit ordering, and startup restoration without touching a user's profile.
const electron = require('electron');
const { app, BrowserWindow } = electron;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawn } = require('node:child_process');
const phase = process.argv.find(arg => arg.startsWith('--session-phase='))?.split('=')[1];
const root = process.argv.find(arg => arg.startsWith('--session-root='))?.slice('--session-root='.length)
  || path.join(__dirname, '../build/adblock-smoke/session-' + Date.now());
const profileDir = path.join(root, 'profiles/default');
const sessionFile = path.join(profileDir, 'session.json');
const expectedFile = path.join(root, 'expected.json');
const deadline = setTimeout(() => { console.error('Session restore smoke timed out:', phase); app.exit(1); }, 90000);
app.disableHardwareAcceleration();

if (!phase) {
  app.whenReady().then(async () => {
    for (const next of ['seed', 'restore', 'last', 'homepage', 'newtab', 'corrupt']) {
      await new Promise((resolve, reject) => {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        const child = spawn(process.execPath, [__filename, '--session-phase=' + next, '--session-root=' + root], {
          env, stdio: 'inherit', windowsHide: true,
        });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error(`${next} exited with ${code}`)));
      });
    }
    clearTimeout(deadline);
    console.log('PASS session restore: six real launches, multiple windows, tab order/selection/pins/mutes, private exclusion, failed URLs, toolbar reload, individual closes, startup modes and corrupt-file recovery');
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
} else {
  app.setPath('userData', root);
  fs.mkdirSync(profileDir, { recursive: true });
  if (['seed', 'homepage', 'newtab', 'corrupt'].includes(phase)) {
    fs.writeFileSync(path.join(profileDir, 'settings.json'), JSON.stringify({
      startupBehavior: ['seed', 'corrupt'].includes(phase) ? 'continue' : phase,
      homepage: 'https://fixture.test/home',
    }));
  }
  if (phase === 'corrupt') fs.writeFileSync(sessionFile, '{"tabs":"invalid session"}');
  fs.mkdirSync(path.join(root, 'filterlists'), { recursive: true });
  for (const list of ['easylist', 'easyprivacy']) {
    fs.copyFileSync(path.join(__dirname, '../resources/filterlists', list + '.txt'), path.join(root, 'filterlists', list + '.txt'));
  }
  app.on('session-created', ses => {
    ses.protocol.handle('https', request => request.url.includes('/unavailable') ? Response.error()
      : new Response('<!doctype html><title>Session fixture</title><body>Session fixture</body>', {
        headers: { 'content-type': 'text/html' },
      }));
  });

  const mainPath = path.join(__dirname, '../src/main/main.js');
  const hiddenWindow = new Proxy(BrowserWindow, {
    construct(target, [options], newTarget) {
      return Reflect.construct(target, [{ ...options, show: false }], newTarget);
    },
  });
  const originalLoad = Module._load;
  try {
    Module._load = function (request, parent, ...args) {
      if (request === 'electron' && parent?.filename === mainPath) return { ...electron, BrowserWindow: hiddenWindow };
      return originalLoad.call(this, request, parent, ...args);
    };
    require(path.join(__dirname, '..', require('../package.json').main));
  } finally {
    Module._load = originalLoad;
  }

  const { createWindow, windowEntryFor } = require('../src/main/main');
  const { DEFAULT_NEW_TAB_URL } = require('../src/main/tabManager');
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, message) {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (await check()) return;
      await pause(20);
    }
    throw new Error(message);
  }
  function entry(win) { return windowEntryFor({ sender: win.webContents }); }
  async function ready(win) {
    await until(() => !win.webContents.isLoading() && entry(win)?.tabManager.activeTab() &&
      [...entry(win).tabManager.tabs.values()].every(tab => !tab.loading), 'Window tabs did not load');
    return entry(win);
  }
  function saved() { return JSON.parse(fs.readFileSync(sessionFile, 'utf8')); }
  function quitAndCheck(expected) {
    app.once('will-quit', () => {
      try {
        assert.deepEqual(saved(), expected);
        console.log('PASS session phase:', phase);
      } catch (error) { console.error(error); app.exit(1); }
    });
    clearTimeout(deadline);
    app.quit();
  }

  app.whenReady().then(async () => {
    const count = phase === 'restore' ? 2 : 1;
    await until(() => BrowserWindow.getAllWindows().length === count, 'Wrong startup window count');
    const normal = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
    const entries = await Promise.all(normal.map(ready));
    if (phase === 'seed') {
      const manager = entries[0].tabManager;
      assert.equal(manager.activeTab().url, DEFAULT_NEW_TAB_URL, 'Continue without a saved session falls back to a new tab');
      manager.navigate(manager.activeId, 'https://fixture.test/first');
      const pinned = manager.createTab('https://fixture.test/second', { pinned: true });
      manager.setMuted(pinned.id, true);
      manager.createTab('bold://settings');
      const failed = manager.createTab('https://fixture.test/unavailable');
      manager.activateTab(pinned.id);
      await ready(normal[0]);
      assert.ok(failed.view.webContents.getURL().startsWith('data:text/html,'));
      assert.equal(manager.serializeSession().tabs.at(-1).url, 'https://fixture.test/unavailable');
      const beforeReload = manager.serializeSession();
      normal[0].webContents.reload();
      await until(() => normal[0].webContents.isLoading(), 'Toolbar did not start reloading');
      await ready(normal[0]);
      assert.deepEqual(manager.serializeSession(), beforeReload, 'Toolbar reload must not create extra tabs');
      const extra = manager.createTab('https://fixture.test/closed');
      manager.closeTab(extra.id);
      manager.activateTab(pinned.id);

      const secondWin = createWindow({ show: false });
      const second = (await ready(secondWin)).tabManager;
      assert.equal(second.order.length, 1, 'New Window must not restore or duplicate the current session');
      second.navigate(second.activeId, 'https://fixture.test/other#section');
      await ready(secondWin);
      const privateWin = createWindow({ incognito: true, show: false });
      const privateManager = (await ready(privateWin)).tabManager;
      privateManager.navigate(privateManager.activeId, 'https://fixture.test/private-secret');
      await ready(privateWin);
      const expected = [manager.serializeSession(), second.serializeSession()];
      fs.writeFileSync(expectedFile, JSON.stringify(expected));
      quitAndCheck(expected);
    } else if (phase === 'restore') {
      const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8'));
      assert.deepEqual(entries.map(e => e.tabManager.serializeSession()), expected);
      assert.equal(entries[0].tabManager.activeTab().view.webContents.isAudioMuted(), true);
      const internal = [...entries[0].tabManager.tabs.values()].find(tab => tab.url.startsWith('bold:'));
      assert.equal(await internal.view.webContents.executeJavaScript('typeof window.boldInternal'), 'object');
      const privateWin = createWindow({ incognito: true, show: false });
      await ready(privateWin);
      normal[0].close();
      await until(() => normal[0].isDestroyed(), 'First window did not close');
      assert.deepEqual(saved(), [expected[1]], 'A closed window must stay closed');
      normal[1].close();
      await until(() => normal[1].isDestroyed(), 'Last normal window did not close');
      assert.deepEqual(saved(), [expected[1]], 'Private windows must not overwrite the last normal session');
      quitAndCheck([expected[1]]);
    } else if (phase === 'last') {
      const expected = JSON.parse(fs.readFileSync(expectedFile, 'utf8')).slice(1);
      assert.deepEqual(entries.map(e => e.tabManager.serializeSession()), expected);
      quitAndCheck(expected);
    } else {
      assert.equal(entries[0].tabManager.order.length, 1);
      assert.equal(entries[0].tabManager.activeTab().url, phase === 'homepage' ? 'https://fixture.test/home' : DEFAULT_NEW_TAB_URL);
      if (phase === 'corrupt') {
        assert.ok(fs.readdirSync(profileDir).some(name => name.startsWith('session.json.invalid-')));
      }
      quitAndCheck(entries.map(e => e.tabManager.serializeSession()));
    }
  }).catch(error => { console.error(error); app.exit(1); });
}
