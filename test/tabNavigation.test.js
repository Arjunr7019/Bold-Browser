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
const { TabManager, normalizeUrlOrSearch } = moduleFixture.exports;

test('search encodes the query at every placeholder and falls back for corrupt templates', () => {
  const query = 'cats & dogs / café';
  const encoded = encodeURIComponent(query);
  assert.equal(normalizeUrlOrSearch(query, 'https://search.test/%s?q=%s'), `https://search.test/${encoded}?q=${encoded}`);
  assert.equal(normalizeUrlOrSearch(query, 'https://search.test?q=%s'), `https://search.test?q=${encoded}`);
  for (const invalid of [null, {}, [], false, 42, 'https://search.test/', 'javascript:%s']) {
    assert.equal(normalizeUrlOrSearch(query, invalid), `https://duckduckgo.com/?q=${encoded}`);
    const f = fixture();
    f.manager.profile.settings.get = () => invalid;
    f.manager.navigate(f.tab.id, query);
    assert.equal(f.loads.at(-1), `https://duckduckgo.com/?q=${encoded}`);
  }
  assert.equal(normalizeUrlOrSearch('example.com', {}), 'https://example.com');
  assert.equal(normalizeUrlOrSearch('localhost:3000', {}), 'http://localhost:3000');
  assert.equal(normalizeUrlOrSearch('bold://settings', {}), 'bold://settings');
});

function fixture({ persistent = true } = {}) {
  let documentUrl = 'https://fixture.test/';
  let reloads = 0;
  const loads = [], history = [], updates = [];
  const contents = Object.assign(new EventEmitter(), {
    getURL: () => documentUrl,
    loadURL: url => { loads.push(url); },
    reload: () => { reloads++; },
    setWindowOpenHandler() {},
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
  });
  const manager = new TabManager(new EventEmitter(), {
    persistent, settings: { get: (_key, fallback) => fallback },
    history: { add: (url, title) => history.push({ url, title }) },
  }, { onTabUpdate: state => updates.push(state) });
  const tab = {
    id: 't1', url: documentUrl, sessionUrl: documentUrl, title: 'Fixture',
    _internalView: false,
    view: { webContents: contents, setBackgroundColor() {} },
  };
  manager.tabs.set(tab.id, tab);
  manager.order.push(tab.id);
  manager._wireEvents(tab);
  function commit(url) {
    documentUrl = url;
    contents.emit('did-navigate', {}, url);
    contents.emit('did-stop-loading');
  }
  function fail(url, code = -105, mainFrame = true) {
    contents.emit('did-fail-load', {}, code, 'ERR_NAME_NOT_RESOLVED', url, mainFrame);
    return loads.at(-1);
  }
  return { manager, tab, contents, loads, history, updates, commit, fail, reloads: () => reloads };
}

test('failed navigation retains the destination throughout error document loading', () => {
  const f = fixture();
  const destination = 'https://unreachable.test/';
  const errorUrl = f.fail(destination);
  assert.ok(errorUrl.startsWith('data:text/html,'));
  // An old document can still be current while the replacement is pending.
  f.contents.emit('did-stop-loading');
  f.commit(errorUrl);
  f.contents.emit('did-navigate-in-page', {}, errorUrl, true);
  assert.equal(f.tab.url, destination);
  assert.equal(f.manager.serializeSession().tabs[0].url, destination);
  assert.ok(f.updates.every(state => state.tabs[0].url === destination));
  assert.deepEqual(f.history, []);
});

test('reload retries the failed destination, including repeated failures, then resumes ordinary reload', () => {
  const f = fixture();
  const destination = 'https://redirect-target.test/offline';
  f.manager.navigate(f.tab.id, 'https://fixture.test/redirect');
  f.commit(f.fail(destination));
  f.manager.reload(f.tab.id);
  assert.equal(f.loads.at(-1), destination);
  assert.equal(f.reloads(), 0);
  f.commit(f.fail(destination));
  f.manager.reload(f.tab.id);
  assert.equal(f.loads.at(-1), destination);
  f.commit(destination);
  assert.equal(f.tab.url, destination);
  assert.deepEqual(f.history.map(entry => entry.url), [destination]);
  f.manager.reload(f.tab.id);
  assert.equal(f.reloads(), 1);
});

test('Back and Forward to older error documents retain their own retry URLs and stay out of history', () => {
  const f = fixture();
  const first = 'https://first.test/', second = 'https://second.test/';
  const firstError = f.fail(first);
  f.commit(firstError);
  const secondError = f.fail(second);
  f.commit(secondError);
  f.commit('https://working.test/');
  for (const [documentUrl, destination] of [[firstError, first], [secondError, second]]) {
    f.commit(documentUrl);
    assert.equal(f.tab.url, destination);
    assert.equal(f.tab.sessionUrl, destination);
    f.manager.reload(f.tab.id);
    assert.equal(f.loads.at(-1), destination);
  }
  assert.deepEqual(f.history.map(entry => entry.url), ['https://working.test/']);
});

test('aborted loads, subframe failures and error document failures do not replace the tab', () => {
  const f = fixture();
  f.fail('https://cancelled.test/', -3);
  f.fail('https://iframe.test/', -105, false);
  assert.deepEqual(f.loads, []);
  assert.equal(f.tab.url, 'https://fixture.test/');
  f.contents.emit('did-navigate-in-page', {}, 'https://iframe.test/#hash', false);
  assert.equal(f.tab.url, 'https://fixture.test/');
  const errorUrl = f.fail('https://offline.test/');
  f.fail(errorUrl);
  assert.equal(f.loads.length, 1);
});

test('an empty failure URL falls back to the requested destination', () => {
  const f = fixture();
  f.manager.navigate(f.tab.id, 'https://offline.test/request');
  f.commit(f.fail(''));
  assert.equal(f.tab.url, 'https://offline.test/request');
  f.manager.reload(f.tab.id);
  assert.equal(f.loads.at(-1), f.tab.url);
});

test('ordinary data documents and internal pages are distinguished from generated errors', () => {
  const f = fixture();
  f.commit(f.fail('https://offline.test/'));
  const dataUrl = 'data:text/html,<title>User document</title>';
  f.commit(dataUrl);
  f.manager.reload(f.tab.id);
  assert.equal(f.reloads(), 1);
  f.commit('bold://settings/');
  assert.deepEqual(f.history.map(entry => entry.url), [dataUrl]);
});

test('private tabs retain retry destinations without recording successful or failed loads', () => {
  const f = fixture({ persistent: false });
  f.commit(f.fail('https://offline.test/'));
  f.manager.reload(f.tab.id);
  assert.equal(f.loads.at(-1), 'https://offline.test/');
  f.commit('https://working.test/');
  assert.deepEqual(f.history, []);
});
