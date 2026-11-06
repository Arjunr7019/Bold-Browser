'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ExtensionManager, popupUrlFor, iconUrlFor } = require('../src/main/extensions');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(entries, loadExtension, { namespaced = true } = {}) {
  const live = [];
  const store = {
    all: () => entries,
    recordLoaded(extensionPath, metadata) {
      Object.assign(entries.find(entry => entry.path === extensionPath), metadata, { lastError: null });
    },
    setLastError(extensionPath, error) {
      entries.find(entry => entry.path === extensionPath).lastError = error;
    },
  };
  const api = {
    async loadExtension(...args) {
      const loaded = await loadExtension(...args);
      live.push(loaded);
      return loaded;
    },
    getAllExtensions: () => live,
  };
  return new ExtensionManager(namespaced ? { extensions: api } : api, store);
}

for (const namespaced of [true, false]) {
  test(`startup callers share completion until a delayed extension loads (${namespaced ? 'namespaced' : 'flat'} API)`, async () => {
    const gate = deferred();
    const calls = [];
    const entries = [{ path: '/extension', id: 'previous-id', enabled: true, lastError: 'previous failure' }];
    const manager = fixture(entries, (extensionPath, options) => {
      calls.push({ extensionPath, options });
      return gate.promise;
    }, { namespaced });
    const startup = manager.loadPersisted();
    const nextWindow = manager.loadPersisted();
    assert.equal(nextWindow, startup);
    let finished = false;
    nextWindow.then(() => { finished = true; });
    await Promise.resolve();
    assert.equal(finished, false);
    assert.equal(manager.list()[0].running, false);
    assert.deepEqual(calls, [{ extensionPath: '/extension', options: { allowFileAccess: true } }]);

    gate.resolve({ id: 'current-id', name: 'Restored popup', version: '1.0',
      manifest: { action: { default_popup: 'popup.html', default_icon: 'icon.png' } } });
    await Promise.all([startup, nextWindow]);
    assert.equal(finished, true);
    assert.equal(manager.loadPersisted(), startup);
    assert.equal(calls.length, 1);
    assert.deepEqual(manager.list()[0], {
      path: '/extension', id: 'current-id', name: 'Restored popup', version: '1.0',
      enabled: true, running: true, lastError: null,
      popupUrl: 'chrome-extension://current-id/popup.html', iconUrl: 'chrome-extension://current-id/icon.png',
    });
  });
}

test('startup completion includes load failures and continues with other enabled extensions', async () => {
  const gate = deferred();
  const entries = [
    { path: '/broken', id: 'broken', enabled: true },
    { path: '/disabled', id: 'disabled', enabled: false },
    { path: '/working', id: 'old-id', enabled: true },
  ];
  const calls = [];
  const manager = fixture(entries, extensionPath => {
    calls.push(extensionPath);
    return extensionPath === '/broken' ? gate.promise : { id: 'working', name: 'Working', version: '1.0' };
  });
  const startup = manager.loadPersisted();
  const waiting = manager.loadPersisted();
  assert.equal(waiting, startup);
  gate.reject(new Error('Extension folder is missing'));
  await waiting;
  assert.deepEqual(calls, ['/broken', '/working']);
  const [broken, disabled, working] = manager.list();
  assert.equal(broken.running, false);
  assert.equal(broken.lastError, 'Extension folder is missing');
  assert.equal(disabled.running, false);
  assert.equal(working.running, true);
  assert.equal(manager.loadPersisted(), startup);
});

test('popupUrlFor: reads MV3 action.default_popup', () => {
  const ext = { id: 'abc123', manifest: { action: { default_popup: 'popup.html' } } };
  assert.equal(popupUrlFor(ext), 'chrome-extension://abc123/popup.html');
});

test('popupUrlFor: reads MV2 browser_action.default_popup', () => {
  const ext = { id: 'abc123', manifest: { browser_action: { default_popup: 'ui/popup.html' } } };
  assert.equal(popupUrlFor(ext), 'chrome-extension://abc123/ui/popup.html');
});

test('popupUrlFor: returns null when no popup is declared', () => {
  assert.equal(popupUrlFor({ id: 'abc123', manifest: {} }), null);
  assert.equal(popupUrlFor({ id: 'abc123', manifest: { action: {} } }), null);
});

test('iconUrlFor: prefers action.default_icon (string form)', () => {
  const ext = { id: 'abc123', manifest: { action: { default_icon: 'icon.png' }, icons: { '48': 'other.png' } } };
  assert.equal(iconUrlFor(ext), 'chrome-extension://abc123/icon.png');
});

test('iconUrlFor: handles action.default_icon as a size map', () => {
  const ext = { id: 'abc123', manifest: { action: { default_icon: { '16': 'i16.png', '32': 'i32.png' } } } };
  assert.equal(iconUrlFor(ext), 'chrome-extension://abc123/i32.png');
});

test('iconUrlFor: falls back to top-level manifest.icons when no action icon', () => {
  const ext = { id: 'abc123', manifest: { icons: { '16': 'i16.png', '48': 'i48.png' } } };
  assert.equal(iconUrlFor(ext), 'chrome-extension://abc123/i48.png');
});

test('iconUrlFor: returns null when the manifest has no icons at all', () => {
  assert.equal(iconUrlFor({ id: 'abc123', manifest: {} }), null);
});
