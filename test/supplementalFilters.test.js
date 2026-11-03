'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FilterListManager } = require('../src/main/adblock/filterListManager');
const { CompatibleEngine } = require('../src/main/adblock/compatibleEngine');
const { attachAdBlockToSession } = require('../src/main/adblock/sessionBridge');
const brave = require('../src/main/adblock/braveEngine');
const hosts = require('./fixtures/reportedAdHosts');
const paths = require('./fixtures/reportedAdPaths');
const resourcesDir = path.join(__dirname, '../resources');

function manager(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-hosts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new FilterListManager({ userDataDir: dir, resourcesDir, lists: [
    { id: 'easylist', url: 'https://example.test/easylist' },
    { id: 'easyprivacy', url: 'https://example.test/easyprivacy' },
  ] });
}

function sessionFilters(text, native) {
  const engine = new CompatibleEngine();
  engine.loadFilterListText(text);
  const rust = native ? brave.buildEngine(text) : null;
  if (native) assert.ok(rust, 'The installed native engine must build');
  let listener;
  attachAdBlockToSession({ webRequest: { onBeforeRequest(fn) { listener = fn; } } }, engine, { get: () => rust });
  return { engine, check(url, resourceType = 'script', source = 'https://news.example/') {
    let response;
    listener({ url, resourceType, method: 'GET', frame: { url: source },
      webContents: { isDestroyed: () => false, getURL: () => source },
    }, value => { response = value; });
    return response.cancel;
  } };
}

for (const native of [false, true]) {
  test(`reported test-site script probes block only for those sites with ${native ? 'Rust' : 'Ghostery'}`, {
    skip: native && !brave.isAvailable(),
  }, t => {
    const { check } = sessionFilters(manager(t).loadAvailableText(), native);
    for (const source of ['https://adblock.turtlecute.org/', 'https://adblocktester.pages.dev/']) {
      for (const url of ['https://adblock.turtlecute.org/pagead.js', 'https://adblock.turtlecute.org/widget/ads.js',
        ...['ads', 'pagead', 'advertisement', 'analytics'].flatMap(name => [
          new URL(`${name}.js`, source).href, new URL(`bait/${name}.js?v=2`, source).href,
        ]),
        'https://cdn.example/pagead.js?probe=1', 'https://cdn.example/widget/ads.js']) {
        assert.equal(check(url, 'script', source), true, `${url} from ${source}`);
        assert.equal(check(url, 'script', 'https://unrelated.example/'), false, `Source domain: ${url}`);
        assert.equal(check(url, 'image', source), false, `Resource type: ${url}`);
      }
      assert.equal(check(new URL('app.js', source).href, 'script', source), false);
      for (const path of ['/my-analytics.js', '/analytics.json', '/analytics.js/module.js', '/article?file=analytics.js']) {
        assert.equal(check(new URL(path, source).href, 'script', source), false, path);
      }
    }
    for (const name of ['ads', 'pagead', 'advertisement', 'analytics']) {
      const url = `https://adblocktester.pages.dev/${name}.js?probe=1`;
      assert.equal(check(url, 'script', 'https://adblocktester.pages.dev/'), true, url);
      assert.equal(check(url, 'script', 'https://adblocktester.pages.dev.unrelated.test/'), false);
    }
  });

  test(`reported hosts and paths block through the session bridge with ${native ? 'Rust' : 'Ghostery'}`, {
    skip: native && !brave.isAvailable(),
  }, t => {
    const { engine, check } = sessionFilters(manager(t).loadAvailableText(), native);
    const supplemental = fs.readFileSync(path.join(resourcesDir, 'filterlists/bold-supplemental.txt'), 'utf8');
    // Isolate scope checks from the upstream lists' own generic URL patterns.
    // Ordinary upstream allow rules must not undo these explicit host blocks.
    const { check: checkSupplemental } = sessionFilters(supplemental + '\n' + [...hosts, ...paths].map(target => `@@||${target}^`).join('\n'), native);

    for (const host of hosts) {
      for (const resourceType of ['mainFrame', 'subFrame', 'script', 'image', 'xhr', 'ping', 'other']) {
        for (const source of ['https://news.example/', `https://${host}/`, 'https://www.youtube.com/']) {
          assert.equal(check(`https://${host}/`, resourceType, source), true, `${host}: ${resourceType} from ${source}`);
        }
      }
      assert.equal(check(`http://${host}/probe.js`), true, `HTTP ${host}`);
      assert.equal(check(`wss://${host}/socket`, 'webSocket'), true, `WebSocket ${host}`);
      assert.equal(check(`https://sub.${host}/probe.js`), true, `Subdomain ${host}`);
      assert.equal(checkSupplemental(`https://${host}/`), true, `Override upstream exception ${host}`);
      assert.equal(checkSupplemental(`https://${host}.unrelated.example/`), false, `Hostname boundary ${host}`);
      assert.equal(checkSupplemental(`https://unrelated.example/?url=https://${host}/`), false, `Query string ${host}`);
    }
    for (const endpoint of paths) {
      const { hostname, pathname } = new URL(`https://${endpoint}`);
      for (const url of [`https://${endpoint}`, `https://${endpoint}?id=1`, `https://${endpoint}/pixel`,
        `http://${endpoint}`, `https://sub.${endpoint}`]) {
        for (const resourceType of ['mainFrame', 'script', 'image', 'xhr', 'ping']) {
          for (const source of ['https://news.example/', `https://${hostname}/`]) {
            assert.equal(check(url, resourceType, source), true, `Path endpoint: ${url} from ${source}`);
          }
        }
        assert.equal(checkSupplemental(url), true, `Override upstream path exception: ${url}`);
      }
      for (const url of [`https://${hostname}/`, `https://${hostname}/feed`, `https://${endpoint}-other`,
        `https://${hostname}/other${pathname}`, `https://${hostname}.unrelated.example${pathname}`]) {
        assert.equal(checkSupplemental(url), false, `Path boundary: ${url}`);
        assert.equal(check(url), false, `Unrelated VK page must remain available: ${url}`);
      }
    }
    for (const url of ['https://www.youtube.com/', 'https://www.tiktok.com/', 'https://www.apple.com/',
      'https://books.apple.com/', 'https://cloud.huawei.com/', 'https://www.yahoo.com/',
      'https://cdn.jsdelivr.net/npm/jquery/dist/jquery.min.js']) {
      assert.equal(check(url), false, `Unrelated site must stay available: ${url}`);
    }
    const blocked = engine.stats.totalBlocked;
    engine.setSiteEnabled('news.example', false);
    for (const target of [...hosts, ...paths]) assert.equal(check(`https://${target}`), false);
    engine.setSiteEnabled('news.example', true);
    engine.setEnabled(false);
    for (const target of [...hosts, ...paths]) assert.equal(check(`https://${target}`), false);
    assert.equal(engine.stats.totalBlocked, blocked, 'Disabled protection must not count blocks');
  });
}

test('reported host and path coverage survives successful and rejected subscription updates', async t => {
  const flm = manager(t);
  flm._download = async url => fs.readFileSync(path.join(resourcesDir, 'filterlists', url.split('/').pop() + '.txt'), 'utf8');
  assert.ok((await flm.updateAll()).every(result => result.ok));
  const text = flm.loadAvailableText();
  const engine = new CompatibleEngine();
  engine.loadFilterListText(text);
  for (const target of [...hosts, ...paths]) {
    assert.equal(engine.match({ url: `https://${target}`, topLevelOrigin: 'https://news.example/', resourceType: 'script' }).action,
      'block', target);
  }
  flm._download = async () => '<html>download failed</html>';
  assert.ok((await flm.updateAll()).every(result => !result.ok));
  assert.equal(flm.loadAvailableText(), text);
});
