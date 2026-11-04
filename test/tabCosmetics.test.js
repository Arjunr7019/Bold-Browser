'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const filename = path.resolve(__dirname, '../src/main/tabManager.js');
const localRequire = createRequire(filename);
const moduleFixture = { exports: {} };
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
  module: moduleFixture, __dirname: path.dirname(filename), console, URL,
  require: name => name === 'electron' ? {} : localRequire(name),
}, { filename });
const { TabManager } = moduleFixture.exports;

function fixture() {
  let enabled = true;
  let nextKey = 0;
  const styles = new Map();
  const removed = [];
  const scripts = [];
  const contents = Object.assign(new EventEmitter(), {
    getURL: () => 'https://fixture.test/',
    isDestroyed: () => false,
    setWindowOpenHandler() {}, close() {},
    getLastWebPreferences: () => ({ javascript: true }),
    insertCSS: async css => { const key = `css-${++nextKey}`; styles.set(key, css); return key; },
    removeInsertedCSS: async key => { removed.push(key); styles.delete(key); },
    executeJavaScript: async code => { scripts.push(code); },
  });
  const manager = new TabManager(new EventEmitter(), { settings: { get: () => 'light' } }, {
    cosmetic: { isEnabledForHost: () => enabled, engine: { cssForHost: () => '.ad-banner { display: none !important; }' } },
    brave: { get: () => ({ urlCosmeticResources: () => ({ hide_selectors: ['.native-ad'], injected_script: 'scriptlet()' }) }) },
  });
  const tab = { id: 't1', url: contents.getURL(), view: { webContents: contents, setBackgroundColor() {} } };
  manager._wireEvents(tab);
  return { manager, tab, contents, styles, removed, scripts, setEnabled(value) { enabled = value; } };
}

test('live toggles remove both cosmetic sources, reapply on enable and do not rerun scriptlets', async () => {
  const f = fixture();
  await Promise.all([f.manager._applyCosmeticFilters(f.tab), f.manager._applyBraveEngineCosmetics(f.tab)]);
  assert.equal(f.styles.size, 2);
  assert.equal(f.scripts.length, 1);
  f.setEnabled(false);
  await f.manager.refreshCosmeticFiltering(f.tab);
  assert.equal(f.styles.size, 0);
  assert.equal(f.removed.length, 2);
  f.setEnabled(true);
  await f.manager.refreshCosmeticFiltering(f.tab);
  await f.manager.refreshCosmeticFiltering(f.tab);
  assert.equal(f.styles.size, 2, 'refresh replaces styles instead of accumulating copies');
  assert.equal(f.scripts.length, 1);
});

test('disabling waits for a pending insertion and removes its late CSS key', async () => {
  const f = fixture();
  let complete;
  f.contents.insertCSS = () => new Promise(resolve => { complete = resolve; });
  const insertion = f.manager._applyCosmeticFilters(f.tab);
  f.setEnabled(false);
  const refresh = f.manager.refreshCosmeticFiltering(f.tab);
  f.styles.set('late', 'css');
  complete('late');
  await Promise.all([insertion, refresh]);
  assert.equal(f.styles.size, 0);
  assert.deepEqual(f.removed, ['late']);
});

test('overlapping refreshes leave only the latest enabled styles', async () => {
  const f = fixture();
  await f.manager.refreshCosmeticFiltering(f.tab);
  f.setEnabled(false);
  const disabling = f.manager.refreshCosmeticFiltering(f.tab);
  f.setEnabled(true);
  const enabling = f.manager.refreshCosmeticFiltering(f.tab);
  await Promise.all([disabling, enabling]);
  assert.equal(f.styles.size, 2);
  assert.equal(f.tab._cosmeticCSS.keys.size, 2);
});

test('committed navigation invalidates pending CSS, while in-page navigation preserves it', async () => {
  const f = fixture();
  await f.manager.refreshCosmeticFiltering(f.tab);
  const state = f.tab._cosmeticCSS;
  f.contents.emit('did-navigate-in-page', {}, 'https://fixture.test/#anchor');
  assert.equal(state.keys.size, 2);
  let complete;
  f.contents.insertCSS = () => new Promise(resolve => { complete = resolve; });
  const insertion = f.manager._applyCosmeticFilters(f.tab);
  f.contents.emit('did-navigate', {}, 'https://fixture.test/next');
  assert.equal(state.keys.size, 0);
  complete('old-document');
  await insertion;
  assert.ok(f.removed.includes('old-document'));
  assert.equal(state.keys.size, 0);
});

test('view disposal prevents late CSS keys from entering a replacement view', async () => {
  const f = fixture();
  let complete;
  f.contents.insertCSS = () => new Promise(resolve => { complete = resolve; });
  const insertion = f.manager._applyCosmeticFilters(f.tab);
  f.manager._disposeTab(f.tab);
  f.manager._wireEvents(f.tab);
  complete('old-view');
  await insertion;
  assert.equal(f.tab._cosmeticCSS.keys.size, 0);
  assert.ok(f.removed.includes('old-view'));
});

test('navigation failures and destroyed contents do not reject refresh', async () => {
  const f = fixture();
  f.contents.insertCSS = async () => { throw new Error('Document navigated'); };
  await f.manager.refreshCosmeticFiltering(f.tab);
  f.tab._cosmeticCSS.keys.add('expired');
  f.contents.removeInsertedCSS = async () => { throw new Error('Document navigated'); };
  await f.manager.refreshCosmeticFiltering(f.tab);
  f.contents.isDestroyed = () => true;
  await f.manager.refreshCosmeticFiltering(f.tab);
});
