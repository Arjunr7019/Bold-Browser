'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { DEFAULT_SETTINGS, validateSetting, settingOrDefault } = require('../src/main/settings');

const filename = path.resolve(__dirname, '../src/main/profile.js');
const localRequire = createRequire(filename);
const moduleFixture = { exports: {} };
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
  module: moduleFixture, __dirname: path.dirname(filename), console,
  require: name => name === 'electron' ? { session: { fromPartition: () => ({}) } } : localRequire(name),
}, { filename });
const { loadProfileSettings, createIncognitoProfile } = moduleFixture.exports;

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-settings-'));
  t.after(() => {
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('bold-settings-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('settings accept known defaults and reject unknown keys, wrong types and enums', () => {
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    assert.doesNotThrow(() => validateSetting(key, value));
    for (const wrong of [null, {}, [], 42, typeof value === 'boolean' ? 'false' : false]) {
      assert.throws(() => validateSetting(key, wrong), /must be/);
    }
  }
  for (const key of ['__proto__', 'constructor', 'toString', 'unknown', null, [], {}]) {
    assert.throws(() => validateSetting(key, true), /Unknown setting/);
  }
  assert.throws(() => validateSetting('theme', 'system'), /Light or Dark/);
  assert.throws(() => validateSetting('startupBehavior', 'invalid'), /startup option/);
  assert.throws(() => validateSetting('downloadLocation', 'relative/folder'), /absolute/);
  assert.throws(() => validateSetting('downloadLocation', path.resolve('downloads') + '\0'), /absolute/);
  assert.equal(validateSetting('downloadLocation', path.resolve('downloads')), path.resolve('downloads'));
});

test('homepage normalizes domains and localhost and accepts supported explicit URLs', () => {
  for (const [input, expected] of [
    [' example.com ', 'https://example.com/'],
    ['example.com:8080/path?q=yes#part', 'https://example.com:8080/path?q=yes#part'],
    ['localhost:3000/start', 'http://localhost:3000/start'],
    ['localhost', 'http://localhost/'],
    ['127.0.0.1:8080', 'https://127.0.0.1:8080/'],
    ['https://example.com', 'https://example.com/'],
    ['http://intranet/start', 'http://intranet/start'],
    ['bold://settings', 'bold://settings'],
    ['bold://about/', 'bold://about/'],
    ['about:blank', 'about:blank'],
  ]) assert.equal(validateSetting('homepage', input), expected);
  for (const invalid of ['', '   ', 'search terms', 'example .com', 'javascript:alert(1)',
    'file:///tmp/home.html', 'data:text/html,hello', 'ftp://example.com', 'https://', 'https:/example.com',
    'http://example.com:99999', 'https://user:password@example.com', 'https://example.com/\npath',
    'https://example.com\\path', 'bold://unknown', 'bold://settings/settings.js']) {
    assert.throws(() => validateSetting('homepage', invalid), /valid homepage/, invalid);
  }
});

test('search templates require HTTP(S) and a placeholder outside the URL authority', () => {
  for (const template of ['https://search.test/?q=%s', 'http://localhost:3000/search/%s',
    'https://search.test/#q=%s', 'https://search.test/%s?q=%s',
    'https://search.test?q=%s', 'https://search.test#q=%s']) {
    assert.equal(validateSetting('searchEngineUrl', ` ${template} `), template);
  }
  for (const invalid of ['', 'https://search.test/', 'search.test/?q=%s', 'javascript:%s',
    'file:///tmp/%s', 'ftp://search.test/%s', 'https://%s.test/', 'https://%s@search.test/',
    'https://search.test:99999/?q=%s', 'https://search.test/\n?q=%s', 'https://search.test/?q=%25s',
    'https:///%s.test/', 'https:////search.test/%s']) {
    assert.throws(() => validateSetting('searchEngineUrl', invalid), /HTTP or HTTPS.*%s/, invalid);
  }
});

test('normal and private settings reject invalid writes without changing saved data', t => {
  const dir = directory(t);
  const normal = loadProfileSettings(dir);
  for (const settings of [normal, createIncognitoProfile().settings]) {
    settings.set('homepage', 'example.com');
    assert.equal(settings.get('homepage'), 'https://example.com/');
    const before = JSON.stringify(settings.data);
    for (const [key, value] of [['homepage', 'javascript:alert(1)'], ['searchEngineUrl', {}],
      ['searchEngineUrl', 'https://search.test/'], ['theme', 'invalid'], ['__proto__', {}]]) {
      assert.throws(() => settings.set(key, value));
      assert.equal(JSON.stringify(settings.data), before);
    }
    assert.equal(settings.get('toString', 'fallback'), 'fallback');
  }
  assert.equal(loadProfileSettings(dir).get('homepage'), 'https://example.com/');
  assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), JSON.stringify(normal.data, null, 2));
});

test('profile loading normalizes legacy homepages and backs up invalid navigation settings', t => {
  const dir = directory(t);
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ homepage: 'example.com', theme: 'dark' }));
  assert.equal(loadProfileSettings(dir).get('homepage'), 'https://example.com/');
  assert.equal(loadProfileSettings(dir).get('theme'), 'dark');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  for (const invalid of [{ homepage: 'javascript:alert(1)' }, { searchEngineUrl: 'https://search.test/' },
    { searchEngineUrl: 42 }, { startupBehavior: 'unknown' }, { theme: 'unknown' }]) {
    const raw = JSON.stringify(invalid);
    fs.writeFileSync(file, raw);
    const settings = loadProfileSettings(dir);
    assert.deepEqual(settings.data, DEFAULT_SETTINGS);
    assert.ok(fs.readdirSync(dir).filter(name => name.includes('.invalid-'))
      .some(name => fs.readFileSync(path.join(dir, name), 'utf8') === raw));
  }
});

test('navigation fallbacks tolerate corrupt values and still normalize valid legacy homepages', () => {
  for (const invalid of [undefined, null, {}, [], 42, false, 'javascript:bad']) {
    assert.equal(settingOrDefault('homepage', invalid), DEFAULT_SETTINGS.homepage);
    assert.equal(settingOrDefault('searchEngineUrl', invalid), DEFAULT_SETTINGS.searchEngineUrl);
  }
  assert.equal(settingOrDefault('homepage', 'example.com'), 'https://example.com/');
});
