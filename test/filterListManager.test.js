'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FilterListManager, basicValidate } = require('../src/main/adblock/filterListManager');
const { CompatibleEngine } = require('../src/main/adblock/compatibleEngine');

function manager(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-filters-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new FilterListManager({ userDataDir: dir, resourcesDir: path.join(__dirname, '../resources'),
    lists: [{ id: 'easylist', url: 'https://example.test/ads' }, { id: 'easyprivacy', url: 'https://example.test/privacy' }] });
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
  fs.writeFileSync(flm._cachePath('easylist'), '! updated cache\n||new-ads.example^');
  fs.writeFileSync(flm._cachePath('easyprivacy'), '<html>download error</html>');
  const text = flm.loadAvailableText();
  assert.ok(text.includes('||new-ads.example^'));
  assert.ok(text.includes('Title: EasyPrivacy'));
  assert.equal(flm.needsUpdate(flm.lists[1]), true);
});

test('concurrent updates coalesce, failed downloads retain last-good cache and error status', async (t) => {
  const flm = manager(t);
  const good = '! working cached list\n||ads.example^';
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

test('invalid downloads never overwrite cache; successful updates become fresh', async (t) => {
  const flm = manager(t);
  flm._download = async () => '<html><body>||fake-rule.example^</body></html>';
  assert.equal((await flm.updateList(flm.lists[0])).ok, false);
  assert.equal(fs.existsSync(flm._cachePath('easylist')), false);
  flm._download = async () => '! valid list\n||ads.example^';
  assert.equal((await flm.updateList(flm.lists[0])).ok, true);
  assert.equal(flm.needsUpdate(flm.lists[0]), false);
  assert.equal(basicValidate('! only comments, no blocking rules here').valid, false);
});
