'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CompatibleEngine } = require('../src/main/adblock/compatibleEngine');
const { attachAdBlockToSession } = require('../src/main/adblock/sessionBridge');
const brave = require('../src/main/adblock/braveEngine');

function setup(native, filters = '||ads.example^') {
  const engine = new CompatibleEngine();
  engine.loadFilterListText(filters);
  let listener;
  attachAdBlockToSession({ webRequest: { onBeforeRequest(fn) { listener = fn; } } }, engine, { get: () => native });
  return { engine, check(overrides = {}) {
    let response;
    let calls = 0;
    listener({ url: 'https://ads.example/banner.js', resourceType: 'script', method: 'GET',
      frame: { url: 'https://news.example/' },
      webContents: { isDestroyed: () => false, getURL: () => 'https://news.example/' },
      ...overrides,
    }, (value) => { response = value; calls++; });
    assert.equal(calls, 1);
    assert.equal(typeof response.cancel, 'boolean');
    return response.cancel;
  } };
}

for (const native of [null, { check: () => true }]) {
  test(`switches and counters work with ${native ? 'Rust' : 'fallback'}`, () => {
    const { engine, check } = setup(native);
    assert.equal(check(), true);
    assert.equal(engine.stats.countFor('news.example'), 1);
    engine.setEnabled(false);
    assert.equal(check(), false);
    engine.setEnabled(true);
    engine.setSiteEnabled('news.example', false);
    assert.equal(check(), false);
    assert.equal(engine.stats.totalBlocked, 1);
  });
}

test('native exceptions remain allowed; unexpected results/throws use the fallback', () => {
  assert.equal(setup({ check: () => false }).check(), false);
  assert.equal(setup({ check: () => ({ matched: false }) }).check(), true);
  assert.equal(setup({ check() { throw new Error('native failure'); } }).check(), true);
});

test('uses requesting frame for filters and top-level site for switches and stats', () => {
  let source;
  const { check, engine } = setup({ check(url, sourceUrl, type, method) {
    source = sourceUrl;
    assert.equal(type, 'xhr');
    assert.equal(method, 'POST');
    return true;
  } });
  assert.equal(check({ frame: { url: 'https://embedded.example/' }, resourceType: 'xhr', method: 'POST' }), true);
  assert.equal(source, 'https://embedded.example/');
  assert.equal(engine.stats.countFor('news.example'), 1);
});

test('navigation uses destination site, not the previous page; internal URLs bypass filtering', () => {
  const { engine, check } = setup({ check: () => true });
  engine.setSiteEnabled('news.example', false);
  assert.equal(check({ resourceType: 'mainFrame' }), true);
  assert.equal(check({ url: 'bold://settings', resourceType: 'mainFrame' }), false);
});

test('full-syntax fallback handles paths, types, domains, third-party and exceptions', () => {
  const { check } = setup(null, '/banner/ad.js$script,third-party,domain=news.example\n@@||ads.example/banner/ad.js?allowed$script');
  assert.equal(check({ url: 'https://ads.example/banner/ad.js' }), true);
  assert.equal(check({ url: 'https://ads.example/banner/ad.js', resourceType: 'image' }), false);
  assert.equal(check({ url: 'https://ads.example/banner/ad.js?allowed' }), false);
  assert.equal(check({ url: 'https://ads.example/banner/ad.js', frame: { url: 'https://other.example' } }), false);
  const beacon = setup(null, '||ads.example^$ping');
  assert.equal(beacon.check({ resourceType: 'ping' }), true);
  assert.equal(beacon.check({ resourceType: 'script' }), false);
});

test('the optional real native addon obeys the same filter contract', { skip: !brave.isAvailable() }, () => {
  const engine = brave.buildEngine('||ads.example^$script\n@@||ads.example/allowed.js$script');
  assert.ok(engine);
  const { check } = setup(engine);
  assert.equal(check(), true);
  assert.equal(check({ url: 'https://ads.example/allowed.js' }), false);
  assert.equal(check({ resourceType: 'image' }), false);
});
