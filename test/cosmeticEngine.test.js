'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CosmeticFilterEngine,
  parseCosmeticLine,
  parseCosmeticList,
  isPlausibleSelector,
  hostMatchesDomain,
} = require('../src/main/adblock/cosmeticEngine');

test('parseCosmeticLine: generic rule', () => {
  const rules = parseCosmeticLine('##.ad-banner');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].domain, null);
  assert.equal(rules[0].selector, '.ad-banner');
  assert.equal(rules[0].isException, false);
});

test('parseCosmeticLine: domain-scoped rule', () => {
  const rules = parseCosmeticLine('news.example.com##.sidebar-ad');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].domain, 'news.example.com');
  assert.equal(rules[0].selector, '.sidebar-ad');
});

test('parseCosmeticLine: multiple domains on one rule', () => {
  const rules = parseCosmeticLine('a.example,b.example##.ad');
  assert.equal(rules.length, 2);
  assert.equal(rules[0].domain, 'a.example');
  assert.equal(rules[1].domain, 'b.example');
});

test('parseCosmeticLine: exception rule', () => {
  const rules = parseCosmeticLine('news.example.com#@#.sidebar-ad');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].isException, true);
  assert.equal(rules[0].domain, 'news.example.com');
});

test('parseCosmeticLine: comments ignored', () => {
  assert.equal(parseCosmeticLine('! comment'), null);
  assert.equal(parseCosmeticLine(''), null);
});

test('isPlausibleSelector: rejects selectors that could break out of the stylesheet', () => {
  assert.equal(isPlausibleSelector('.ad'), true);
  assert.equal(isPlausibleSelector('.ad { color: red } body'), false);
  assert.equal(isPlausibleSelector('<script>'), false);
  assert.equal(isPlausibleSelector(''), false);
});

test('hostMatchesDomain: exact and subdomain', () => {
  assert.ok(hostMatchesDomain('news.example.com', 'news.example.com'));
  assert.ok(hostMatchesDomain('m.news.example.com', 'news.example.com'));
  assert.ok(!hostMatchesDomain('othernews.example.com', 'news.example.com'));
});

test('CosmeticFilterEngine: generic rule applies everywhere', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText('##.ad-banner');
  assert.deepEqual(engine.selectorsForHost('any-site.example'), ['.ad-banner']);
});

test('CosmeticFilterEngine: domain-scoped rule only applies to matching host', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText('news.example.com##.sidebar-ad');
  assert.deepEqual(engine.selectorsForHost('news.example.com'), ['.sidebar-ad']);
  assert.deepEqual(engine.selectorsForHost('other.example.com'), []);
});

test('CosmeticFilterEngine: exception removes a matching selector', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText('##.ad-banner\nnews.example.com#@#.ad-banner');
  assert.deepEqual(engine.selectorsForHost('news.example.com'), []);
  assert.deepEqual(engine.selectorsForHost('other.example.com'), ['.ad-banner']);
});

test('CosmeticFilterEngine: cssForHost builds display:none rules', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText('##.ad-banner');
  const css = engine.cssForHost('any-site.example');
  assert.ok(css.includes('.ad-banner'));
  assert.ok(css.includes('display: none !important'));
});

test('CosmeticFilterEngine: cssForHost returns empty string when nothing applies', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText('news.example.com##.sidebar-ad');
  assert.equal(engine.cssForHost('unrelated.example'), '');
});

test('CosmeticFilterEngine: malformed/unsafe selector is dropped, not injected', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText('##.ad { color: red } body');
  assert.deepEqual(engine.selectorsForHost('any-site.example'), []);
});

test('parseCosmeticList: separates generic and domain rules across lines', () => {
  const rules = parseCosmeticList('! comment\n##.generic\nexample.com##.specific\nexample.com#@#.excepted');
  assert.equal(rules.length, 3);
});

test('bundled cosmetics cover Turtlecute static/dynamic selectors only on that site', () => {
  const engine = new CosmeticFilterEngine();
  engine.loadListText(fs.readFileSync(path.join(__dirname, '../resources/filterlists/cosmetic-starter.txt'), 'utf8'));
  for (const selector of ['.adbox.banner_ads.adsbox', '.textads']) {
    assert.ok(engine.selectorsForHost('adblock.turtlecute.org').includes(selector));
    assert.ok(engine.selectorsForHost('sub.adblock.turtlecute.org').includes(selector));
    assert.ok(!engine.selectorsForHost('unrelated.example').includes(selector));
    assert.ok(!engine.selectorsForHost('adblock.turtlecute.org.unrelated.example').includes(selector));
  }
});
