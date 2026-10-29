'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FilterListManager, basicValidate } = require('../src/main/adblock/filterListManager');
const { CompatibleEngine } = require('../src/main/adblock/compatibleEngine');

const resourcesDir = path.join(__dirname, '../resources');
const bundled = id => fs.readFileSync(path.join(resourcesDir, 'filterlists', id + '.txt'), 'utf8');
const malformed = '! supposedly valid list\n! second comment line\nthis is not a valid filter rule';
const rules = count => '! fixture list\n' + Array.from({ length: count }, (_, i) => `||ads-${i}.example^`).join('\n');

function manager(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-filters-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new FilterListManager({ userDataDir: dir, resourcesDir,
    lists: [{ id: 'easylist', url: 'https://example.test/ads' }, { id: 'easyprivacy', url: 'https://example.test/privacy' }], ...options });
}

test('first offline start loads full bundled lists and blocks real ads/trackers without blocking a CDN', (t) => {
  const flm = manager(t);
  const text = flm.loadAvailableText();
  assert.ok(text.includes('Title: EasyList'));
  assert.ok(text.includes('Title: EasyPrivacy'));
  const engine = new CompatibleEngine();
  engine.loadFilterListText(text);
  for (const url of ['https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
    'https://www.google-analytics.com/analytics.js', 'https://connect.facebook.net/en_US/fbevents.js']) {
    assert.equal(engine.match({ url, topLevelOrigin: 'https://news.example', resourceType: 'script' }).action, 'block', url);
  }
  assert.equal(engine.match({ url: 'https://cdn.jsdelivr.net/npm/jquery/dist/jquery.min.js',
    topLevelOrigin: 'https://news.example', resourceType: 'script' }).action, 'allow');
});

test('partial/corrupt cache retains bundled coverage for the other list', (t) => {
  const flm = manager(t);
  fs.writeFileSync(flm._cachePath('easylist'), bundled('easylist') + '\n||new-ads.example^');
  fs.writeFileSync(flm._cachePath('easyprivacy'), '<html>download error</html>');
  const text = flm.loadAvailableText();
  assert.ok(text.includes('||new-ads.example^'));
  assert.ok(text.includes('Title: EasyPrivacy'));
  assert.equal(flm.needsUpdate(flm.lists[1]), true);
});

test('concurrent updates coalesce, failed downloads retain last-good cache and error status', async (t) => {
  const flm = manager(t);
  const good = bundled('easylist');
  fs.writeFileSync(flm._cachePath('easylist'), good);
  let downloads = 0;
  flm._download = async () => { downloads++; throw new Error('offline'); };
  const first = flm.updateAll();
  assert.equal(flm.updateAll(), first);
  assert.ok((await first).every((result) => !result.ok));
  assert.equal(downloads, 2);
  flm.loadAvailableText();
  assert.equal(flm.getStatus().easylist.ok, false);
  assert.equal(fs.readFileSync(flm._cachePath('easylist'), 'utf8'), good);
});

test('invalid downloads never overwrite cache; full updates become fresh for each list', async (t) => {
  const flm = manager(t);
  flm._download = async () => '<html><body>||fake-rule.example^</body></html>';
  assert.equal((await flm.updateList(flm.lists[0])).ok, false);
  assert.equal(fs.existsSync(flm._cachePath('easylist')), false);
  flm._download = async url => bundled(url.endsWith('/ads') ? 'easylist' : 'easyprivacy') + '\n||new-ads.example^';
  for (const result of await flm.updateAll()) {
    assert.equal(result.ok, true);
    assert.ok(result.ruleCount > 50000);
    assert.equal(flm.getStatus()[result.id].ruleCount, result.ruleCount);
  }
  for (const list of flm.lists) assert.equal(flm.needsUpdate(list), false);
  assert.equal(flm.loadCachedText().split('||new-ads.example^').length, 3);
  assert.equal(basicValidate('! only comments, no blocking rules here').valid, false);
});

test('validation requires parsed network blockers; comments, cosmetics, exceptions and disabled rules cannot substitute', () => {
  for (const text of [
    malformed,
    '[Adblock Plus 2.0]\n! first comment\n! second comment',
    '! many comments\n'.repeat(100) + '||ads.example^$unsupported-option',
    '! cosmetic-only fixture\nexample.com##.advertisement',
    '! exception-only fixture\n@@||ads.example^',
    '! disabled fixture\n||ads.example^\n||ads.example^$badfilter',
  ]) assert.equal(basicValidate(text).valid, false, text);
  const duplicate = '! repeated rules\n' + '||ads.example^\n'.repeat(100);
  assert.equal(basicValidate(duplicate).blockingRuleCount, 1);
  assert.equal(basicValidate(duplicate, { minBlockingRules: 2 }).valid, false);
  const fullSyntax = '! full syntax\n/ads/script.js$script,third-party\n/track[0-9]+/$image\n||ads.example^\n@@||safe.example^\nexample.com##.ad';
  assert.deepEqual(basicValidate(fullSyntax), { valid: true, blockingRuleCount: 3 });
});

test('the reported malformed update retains last-known-good EasyList and independent EasyPrivacy coverage', async (t) => {
  const flm = manager(t);
  const good = bundled('easylist') + '\n||cached-ads.example^';
  fs.writeFileSync(flm._cachePath('easylist'), good);
  flm._download = async url => url.endsWith('/ads') ? malformed : bundled('easyprivacy') + '\n||new-tracker.example^';
  const results = await flm.updateAll();
  assert.equal(results[0].ok, false);
  assert.equal(results[1].ok, true);
  assert.equal(flm.getStatus().easylist.ok, false);
  assert.equal(fs.readFileSync(flm._cachePath('easylist'), 'utf8'), good);
  assert.equal(fs.existsSync(flm._tempPath('easylist')), false);
  const text = flm.loadAvailableText();
  assert.ok(text.includes('||cached-ads.example^'));
  assert.ok(text.includes('||new-tracker.example^'));
  const engine = new CompatibleEngine();
  engine.loadFilterListText(text);
  for (const url of ['https://ad.doubleclick.net/adj/ads', 'https://www.google-analytics.com/analytics.js']) {
    assert.equal(engine.match({ url, topLevelOrigin: 'https://news.example', resourceType: 'script' }).action, 'block', url);
  }
});

test('startup rejects malformed and implausibly small caches and retries updates instead of suppressing bundled protection', async (t) => {
  const flm = manager(t);
  fs.writeFileSync(flm._cachePath('easylist'), malformed);
  fs.writeFileSync(flm._cachePath('easyprivacy'), rules(1));
  assert.equal(flm.loadCachedText(), '');
  const text = flm.loadAvailableText();
  assert.ok(text.includes('Title: EasyList'));
  assert.ok(text.includes('Title: EasyPrivacy'));
  for (const list of flm.lists) assert.equal(flm.needsUpdate(list), true);
  let downloads = 0;
  flm._download = async () => { downloads++; return malformed; };
  assert.ok((await flm.updateAll({ onlyStale: true })).every(result => !result.ok));
  assert.equal(downloads, 2);
  assert.equal(flm.loadAvailableText(), text);
});

test('large truncations cannot replace either bundled list, even when the absolute rule floor is met', async (t) => {
  const flm = manager(t);
  flm._download = async () => rules(10000);
  for (const list of flm.lists) {
    const result = await flm.updateList(list);
    assert.deepEqual(result, { ok: false, error: 'insufficient_blocking_rules' });
    assert.equal(fs.existsSync(flm._cachePath(list.id)), false);
    // The same coverage check applies to files left by older app versions.
    fs.writeFileSync(flm._cachePath(list.id), rules(10000));
    assert.equal(flm.needsUpdate(list), true);
  }
  assert.equal(flm.loadCachedText(), '');
  assert.ok(flm.loadAvailableText().includes('Title: EasyList'));
});

test('last-known-good counts also prevent large losses for custom lists while allowing normal churn', async (t) => {
  const flm = manager(t, { resourcesDir: undefined, lists: [{ id: 'custom', url: 'https://example.test/custom' }] });
  const list = flm.lists[0];
  const good = rules(6);
  fs.writeFileSync(flm._cachePath(list.id), good);
  flm._download = async () => rules(2);
  assert.deepEqual(await flm.updateList(list), { ok: false, error: 'insufficient_blocking_rules' });
  assert.equal(fs.readFileSync(flm._cachePath(list.id), 'utf8'), good);
  flm._download = async () => rules(3);
  assert.deepEqual(await flm.updateList(list), { ok: true, ruleCount: 3 });
  assert.equal(flm.needsUpdate(list), false);
});

test('missing bundles and custom validators cannot bypass protection floors', async (t) => {
  const flm = manager(t, { resourcesDir: undefined });
  for (const text of [malformed, rules(1), '! duplicated rule\n' + '||ads.example^\n'.repeat(10000)]) {
    flm._download = async () => text;
    assert.ok((await flm.updateAll({ validate: () => ({ valid: true }) })).every(result => !result.ok));
  }
  assert.equal(flm.loadCachedText(), '');
  flm._download = async () => bundled('easylist');
  assert.deepEqual(await flm.updateList(flm.lists[0], {
    validate: () => ({ valid: false, reason: 'additional_check_failed' }),
  }), { ok: false, error: 'additional_check_failed' });
  assert.equal(fs.existsSync(flm._cachePath('easylist')), false);
});
