'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AdBlockEngine, parseLine, parseFilterList, hostMatchesDomain } = require('../src/main/adblock/engine');

test('parseLine: basic block rule', () => {
  const rule = parseLine('||ads.example.com^');
  assert.ok(rule);
  assert.equal(rule.domain, 'ads.example.com');
  assert.equal(rule.isException, false);
});

test('parseLine: exception rule', () => {
  const rule = parseLine('@@||allowed.example.com^');
  assert.ok(rule);
  assert.equal(rule.isException, true);
  assert.equal(rule.domain, 'allowed.example.com');
});

test('parseLine: comments and headers are ignored', () => {
  assert.equal(parseLine('! this is a comment'), null);
  assert.equal(parseLine('[Adblock Plus 2.0]'), null);
  assert.equal(parseLine(''), null);
});

test('parseLine: resource-type and third-party options', () => {
  const rule = parseLine('||tracker.example.com^$third-party,script,image');
  assert.ok(rule);
  assert.equal(rule.thirdPartyOnly, true);
  assert.ok(rule.resourceTypes.has('script'));
  assert.ok(rule.resourceTypes.has('image'));
});

test('hostMatchesDomain: exact and subdomain matches', () => {
  assert.ok(hostMatchesDomain('ads.example.com', 'ads.example.com'));
  assert.ok(hostMatchesDomain('sub.ads.example.com', 'ads.example.com'));
  assert.ok(!hostMatchesDomain('notads.example.com', 'ads.example.com'));
});

test('AdBlockEngine: blocks a matched domain', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  const result = engine.match({
    url: 'https://ads.example.com/banner.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(result.action, 'block');
});

test('AdBlockEngine: allows unmatched domain', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  const result = engine.match({
    url: 'https://cdn.example.org/app.js',
    resourceType: 'script',
    thirdParty: false,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(result.action, 'allow');
});

test('AdBlockEngine: exception rule overrides a block rule', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^\n@@||ads.example.com^');
  const result = engine.match({
    url: 'https://ads.example.com/banner.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(result.action, 'allow');
  assert.equal(result.reason, 'list_exception');
});

test('AdBlockEngine: third-party-only rule does not block first-party', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||tracker.example.com^$third-party');
  const result = engine.match({
    url: 'https://tracker.example.com/x.js',
    resourceType: 'script',
    thirdParty: false,
    topLevelOrigin: 'https://tracker.example.com',
  });
  assert.equal(result.action, 'allow');
});

test('AdBlockEngine: resource-type-restricted rule only blocks listed types', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^$image');
  const blockedImage = engine.match({
    url: 'https://ads.example.com/pixel.gif',
    resourceType: 'image',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  const allowedScript = engine.match({
    url: 'https://ads.example.com/lib.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(blockedImage.action, 'block');
  assert.equal(allowedScript.action, 'allow');
});

test('AdBlockEngine: globally disabled engine allows everything', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  engine.setEnabled(false);
  const result = engine.match({
    url: 'https://ads.example.com/banner.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(result.action, 'allow');
  assert.equal(result.reason, 'engine_disabled');
});

test('AdBlockEngine: per-site exception (Shields off) allows everything on that site', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  engine.setSiteEnabled('news.example.org', false);
  const result = engine.match({
    url: 'https://ads.example.com/banner.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(result.action, 'allow');
  assert.equal(result.reason, 'site_exception');
});

test('AdBlockEngine: does not naively block every URL containing "ads"', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  // Regression guard against the "block anything with the word ads in it"
  // anti-pattern the spec explicitly warns against.
  const result = engine.match({
    url: 'https://myawesomereads.com/index.html',
    resourceType: 'document',
    thirdParty: false,
    topLevelOrigin: 'https://myawesomereads.com',
  });
  assert.equal(result.action, 'allow');
});

test('AdBlockEngine: BlockStats counts blocks per top-level host', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  engine.match({
    url: 'https://ads.example.com/a.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://site-one.test',
  });
  engine.match({
    url: 'https://ads.example.com/b.js',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://site-one.test',
  });
  assert.equal(engine.stats.countFor('site-one.test'), 2);
  assert.equal(engine.stats.totalBlocked, 2);
});

test('parseFilterList: separates block and exception rules', () => {
  const { blockRules, exceptionRules } = parseFilterList(
    '! comment\n||a.example^\n@@||b.example^\n||c.example^$script'
  );
  assert.equal(blockRules.length, 2);
  assert.equal(exceptionRules.length, 1);
});

test('parseLine: domain + path rule is parsed', () => {
  const rule = parseLine('||youtube.com/pagead/^');
  assert.ok(rule);
  assert.equal(rule.domain, 'youtube.com');
  assert.equal(rule.pathPrefix, '/pagead/');
});

test('AdBlockEngine: domain+path rule blocks only matching paths', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||youtube.com/pagead/^');
  const blocked = engine.match({
    url: 'https://youtube.com/pagead/adview',
    resourceType: 'xhr',
    thirdParty: false,
    topLevelOrigin: 'https://youtube.com/watch?v=x',
  });
  const allowed = engine.match({
    url: 'https://youtube.com/watch?v=x',
    resourceType: 'document',
    thirdParty: false,
    topLevelOrigin: 'https://youtube.com/watch?v=x',
  });
  assert.equal(blocked.action, 'block');
  assert.equal(allowed.action, 'allow');
});

test('AdBlockEngine: domain-only rule still matches regardless of path (backward compatible)', () => {
  const engine = new AdBlockEngine();
  engine.loadFilterListText('||ads.example.com^');
  const result = engine.match({
    url: 'https://ads.example.com/any/path/at/all',
    resourceType: 'script',
    thirdParty: true,
    topLevelOrigin: 'https://news.example.org',
  });
  assert.equal(result.action, 'block');
});
