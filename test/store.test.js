'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonStore, SessionStore, HistoryStore, BookmarkStore, PermissionStore, ExtensionStore } = require('../src/main/store');

const defaults = { homepage: 'https://example.test/', javascriptEnabled: true, theme: 'light' };
const timestamp = '2026-10-31T00:00:00.000Z';
const page = { url: 'https://example.test/', title: 'Example' };
const historyEntry = { ...page, visitedAt: timestamp };
const bookmarkEntry = { ...page, addedAt: timestamp };
const permissionEntry = { origin: 'https://example.test', permission: 'notifications', decision: 'granted', decidedAt: timestamp };
const permissionKey = `${permissionEntry.origin}|${permissionEntry.permission}`;
const extensionPath = path.resolve('fixtures', 'extension');
const extensionEntry = { path: extensionPath, id: 'extension-id', name: 'Example', version: '1.0',
  enabled: true, addedAt: timestamp, lastError: null };
const sessionWindow = { activeIndex: 0, tabs: [{ url: page.url, pinned: true, muted: false }] };

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-store-'));
  t.after(() => {
    const root = path.resolve(os.tmpdir());
    const target = path.resolve(dir);
    assert.equal(path.dirname(target), root);
    assert.ok(path.basename(target).startsWith('bold-store-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return dir;
}

function backups(file) {
  return fs.readdirSync(path.dirname(file))
    .filter(name => name.startsWith(`${path.basename(file)}.invalid-`))
    .map(name => path.join(path.dirname(file), name));
}

const stores = [
  { name: 'session', create: file => new SessionStore(file), empty: [], read: store => store.windows,
    valid: [sessionWindow], loaded: [sessionWindow],
    invalid: [null, {}, true, [null], [{}], [{ tabs: null, activeIndex: 0 }],
      [{ ...sessionWindow, activeIndex: -1 }], [{ ...sessionWindow, activeIndex: 1 }],
      [{ ...sessionWindow, activeIndex: '0' }],
      ...[null, {}, { url: page.url }, { url: 'invalid', pinned: false, muted: false },
        { url: 'javascript:alert(1)', pinned: false, muted: false },
        { url: page.url, pinned: 'true', muted: false }].map(tab => ({ tabs: [tab], activeIndex: 0 }))
        .map(window => [window])],
    mutate(store) { store.save([sessionWindow]); },
  },
  { name: 'settings', create: file => new JsonStore(file, defaults),
    empty: defaults, read: store => store.data, valid: { theme: 'dark' },
    loaded: { ...defaults, theme: 'dark' },
    invalid: [null, [], true, 42, 'settings', { javascriptEnabled: 'false' }, { homepage: {} },
      { theme: null }, { unknownSetting: 'value' }, JSON.parse('{"__proto__":{"polluted":true}}')],
    mutate(store) { store.set('theme', 'dark'); assert.equal(store.get('theme'), 'dark'); },
  },
  { name: 'history', create: file => new HistoryStore(file), empty: [], read: store => store.all(),
    valid: [historyEntry], loaded: [historyEntry],
    invalid: [null, {}, true, 42, 'history', [null], [{}], [historyEntry, null],
      [{ ...historyEntry, url: {} }], [{ ...historyEntry, title: 1 }],
      [{ ...historyEntry, visitedAt: 'not-a-date' }], [{ ...page }]],
    mutate(store) {
      store.add(page.url, page.title);
      assert.equal(store.all().at(-1).url, page.url);
      store.clear();
      assert.deepEqual(store.all(), []);
      store.add(page.url, page.title);
    },
  },
  { name: 'bookmarks', create: file => new BookmarkStore(file), empty: [], read: store => store.all(),
    valid: [bookmarkEntry], loaded: [bookmarkEntry],
    invalid: [null, {}, true, 42, 'bookmarks', [null], [{}], [bookmarkEntry, null],
      [{ ...bookmarkEntry, url: '' }], [{ ...bookmarkEntry, title: [] }],
      [{ ...bookmarkEntry, addedAt: null }], [{ ...page }]],
    mutate(store) {
      store.add(page.url, page.title);
      store.add(page.url, page.title);
      assert.equal(store.all().length, 1);
      store.remove(page.url);
      assert.deepEqual(store.all(), []);
      store.add(page.url, page.title);
    },
  },
  { name: 'permissions', create: file => new PermissionStore(file), empty: [], read: store => store.all(),
    valid: { [permissionKey]: permissionEntry }, loaded: [permissionEntry],
    invalid: [null, [], true, 42, 'permissions', { [permissionKey]: null }, { [permissionKey]: {} },
      { [permissionKey]: { ...permissionEntry, decision: 'allow' } },
      { [permissionKey]: { ...permissionEntry, origin: 1 } },
      { [permissionKey]: { ...permissionEntry, permission: null } },
      { [permissionKey]: { ...permissionEntry, decidedAt: 'invalid' } },
      { mismatchedKey: permissionEntry }, { [permissionKey]: permissionEntry, extra: null }],
    mutate(store) {
      assert.equal(store.get('https://absent.test', 'media'), null);
      store.remember(permissionEntry.origin, permissionEntry.permission, 'denied');
      assert.equal(store.get(permissionEntry.origin, permissionEntry.permission), 'denied');
      store.forget(permissionEntry.origin, permissionEntry.permission);
      assert.equal(store.get(permissionEntry.origin, permissionEntry.permission), null);
      store.remember(permissionEntry.origin, permissionEntry.permission, 'granted');
    },
  },
  { name: 'extensions', create: file => new ExtensionStore(file), empty: [], read: store => store.all(),
    valid: { [extensionPath]: extensionEntry }, loaded: [extensionEntry],
    invalid: [null, [], true, 42, 'extensions', { [extensionPath]: null }, { [extensionPath]: {} },
      { mismatchedKey: extensionEntry },
      { relative: { ...extensionEntry, path: 'relative' } },
      { [extensionPath]: { ...extensionEntry, enabled: 'false' } },
      { [extensionPath]: { ...extensionEntry, id: null } },
      { [extensionPath]: { ...extensionEntry, name: {} } },
      { [extensionPath]: { ...extensionEntry, version: 1 } },
      { [extensionPath]: { ...extensionEntry, addedAt: 1 } },
      { [extensionPath]: { ...extensionEntry, lastError: {} } },
      { [extensionPath]: extensionEntry, extra: null }],
    mutate(store) {
      assert.equal(store.get(path.resolve('absent')), null);
      store.add(extensionEntry);
      store.setEnabled(extensionPath, false);
      assert.equal(store.get(extensionPath).enabled, false);
      store.setLastError(extensionPath, 'Load error');
      assert.equal(store.get(extensionPath).lastError, 'Load error');
      store.recordLoaded(extensionPath, { id: 'new-id', name: 'Updated', version: '2.0' });
      assert.equal(store.get(extensionPath).lastError, null);
      assert.equal(store.get(extensionPath).id, 'new-id');
      store.remove(extensionPath);
      assert.deepEqual(store.all(), []);
      store.add(extensionEntry);
    },
  },
];

for (const spec of stores) {
  test(`${spec.name}: invalid JSON containers/entries recover and preserve the original bytes`, t => {
    const dir = directory(t);
    const inputs = [...spec.invalid.map(value => JSON.stringify(value)), '{invalid json', ''];
    for (const [index, raw] of inputs.entries()) {
      const file = path.join(dir, `${index}.json`);
      fs.writeFileSync(file, raw);
      const store = spec.create(file);
      assert.deepEqual(spec.read(store), spec.empty, raw);
      const preserved = backups(file);
      assert.equal(preserved.length, 1);
      assert.equal(fs.readFileSync(preserved[0], 'utf8'), raw);
      assert.equal(fs.readFileSync(file, 'utf8'), raw, 'Loading must leave the original untouched');
      assert.doesNotThrow(() => spec.mutate(store), raw);
      const reloaded = spec.create(file);
      assert.deepEqual(spec.read(reloaded), spec.read(store), 'Recovered operations must persist valid data');
      assert.deepEqual(backups(file), preserved, 'A valid save must not require another backup');
      assert.equal(fs.readFileSync(preserved[0], 'utf8'), raw, 'Subsequent saves must preserve the backup');
    }
  });

  test(`${spec.name}: valid data survives loading and subsequent mutations`, t => {
    const file = path.join(directory(t), 'store.json');
    fs.writeFileSync(file, JSON.stringify(spec.valid));
    const store = spec.create(file);
    assert.deepEqual(spec.read(store), spec.loaded);
    assert.deepEqual(backups(file), []);
    spec.mutate(store);
    assert.deepEqual(spec.read(spec.create(file)), spec.read(store));
    assert.deepEqual(backups(file), []);
  });

  test(`${spec.name}: a missing file starts empty and can be saved`, t => {
    const file = path.join(directory(t), 'new-profile', 'store.json');
    const store = spec.create(file);
    assert.deepEqual(spec.read(store), spec.empty);
    assert.equal(fs.existsSync(file), false);
    spec.mutate(store);
    assert.deepEqual(spec.read(spec.create(file)), spec.read(store));
    assert.deepEqual(backups(file), []);
  });

  test(`${spec.name}: backup failure keeps the damaged original intact and operations usable in memory`, t => {
    const file = path.join(directory(t), 'store.json');
    const raw = 'null';
    fs.writeFileSync(file, raw);
    const warnings = [];
    const copy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('Backup denied'); });
    t.mock.method(console, 'warn', message => warnings.push(message));
    const store = spec.create(file);
    copy.mock.restore();
    assert.deepEqual(spec.read(store), spec.empty);
    spec.mutate(store);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    assert.deepEqual(backups(file), []);
    assert.equal(warnings.length, 1);
  });

  test(`${spec.name}: read errors do not overwrite an unreadable profile`, t => {
    const file = path.join(directory(t), 'store.json');
    const raw = JSON.stringify(spec.valid);
    fs.writeFileSync(file, raw);
    const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('Read denied'), { code: 'EACCES' }); });
    t.mock.method(console, 'warn', () => {});
    const store = spec.create(file);
    read.mock.restore();
    assert.deepEqual(spec.read(store), spec.empty);
    spec.mutate(store);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.deepEqual(backups(file), []);
  });
}

test('repeated recovery uses unique backups without overwriting earlier evidence', t => {
  const file = path.join(directory(t), 'history.json');
  const original = Buffer.from('  null\r\n');
  fs.writeFileSync(file, original);
  new HistoryStore(file);
  new HistoryStore(file).add(page.url, page.title);
  assert.equal(backups(file).length, 2);
  for (const backup of backups(file)) assert.deepEqual(fs.readFileSync(backup), original);
  assert.equal(new HistoryStore(file).all().length, 1);
});

test('valid empty containers and inherited setting names do not become user data', t => {
  const dir = directory(t);
  for (const [index, spec] of stores.entries()) {
    const file = path.join(dir, `${index}.json`);
    fs.writeFileSync(file, JSON.stringify(['session', 'history', 'bookmarks'].includes(spec.name) ? [] : {}));
    assert.deepEqual(spec.read(spec.create(file)), spec.empty);
    assert.deepEqual(backups(file), []);
  }
  const settings = new JsonStore(path.join(dir, 'settings.json'), defaults);
  assert.equal(settings.get('toString', 'fallback'), 'fallback');
  assert.equal(settings.get('__proto__', 'fallback'), 'fallback');
});
