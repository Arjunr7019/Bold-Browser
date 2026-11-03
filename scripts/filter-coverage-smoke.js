'use strict';

// Exercise production tabs and cosmetic setup with local HTTPS responses.
// The fixture uses the script paths and selectors reported in the screenshots.
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const { getNormalProfile } = require('../src/main/profile');
const native = require('../src/main/adblock/braveEngine');

const root = path.join(__dirname, '../build/adblock-smoke/filter-coverage-' + Date.now());
const targetHost = 'adblock.turtlecute.org';
const targetUrl = `https://${targetHost}/fixture`;
const scriptPaths = ['/widget/ads.js', '/ads.js', '/pagead.js', '/advertisement.js', '/analytics.js'];
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Filter coverage smoke timed out'); app.exit(1); }, 45000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}

const fixtures = new WeakMap();
function configure(ses) {
  if (fixtures.has(ses)) return fixtures.get(ses);
  const hits = [];
  fixtures.set(ses, hits);
  ses.protocol.handle('https', request => {
    const url = new URL(request.url);
    hits.push(url);
    if (scriptPaths.includes(url.pathname)) {
      return new Response('window.fixtureScriptExecuted = true;', {
        headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store' },
      });
    }
    return new Response(`<!doctype html><title>Filter coverage fixture</title>
      <body><div id="staticAd" class="adbox banner_ads adsbox">Static ad</div>
      <div id="content">Article content</div>
      <script>
        window.probes = {};
        function probe(name, url) {
          return new Promise(resolve => {
            const script = document.createElement('script');
            script.src = url;
            script.onload = () => { window.probes[name] = 'loaded'; resolve(); };
            script.onerror = () => { window.probes[name] = 'blocked'; resolve(); };
            document.head.appendChild(script);
          });
        }
        Promise.all(${JSON.stringify(scriptPaths)}.map(url => probe(url, url + '?probe=1')))
          .then(() => { window.probesReady = true; });
      </script></body>`, {
      headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
    });
  });
  return hits;
}

async function loadedTab(manager, url) {
  const tab = manager.createTab(url);
  await once(tab.view.webContents, 'did-finish-load');
  return tab;
}
async function verify(tab, hits, { blocked, hidden }) {
  const contents = tab.view.webContents;
  await until(() => contents.executeJavaScript('window.probesReady === true'), 'Script probes did not complete');
  const outcome = blocked ? 'blocked' : 'loaded';
  assert.deepEqual(await contents.executeJavaScript('window.probes'), Object.fromEntries(scriptPaths.map(path => [path, outcome])));
  const scriptHits = hits.filter(url => scriptPaths.includes(url.pathname));
  assert.equal(scriptHits.length, blocked ? 0 : scriptPaths.length, 'Only allowed scripts may reach the fixture handler');

  const display = hidden ? 'none' : 'block';
  await until(() => contents.executeJavaScript(
    `getComputedStyle(document.getElementById('staticAd')).display === ${JSON.stringify(display)}`),
  `Static cosmetic probe should be ${hidden ? 'hidden' : 'visible'}`);
  assert.equal(await contents.executeJavaScript(`
    (() => {
      const dynamic = document.createElement('div');
      dynamic.className = 'textads adsbygoogle';
      dynamic.textContent = 'Dynamic ad';
      document.body.appendChild(dynamic);
      return getComputedStyle(dynamic).display;
    })()
  `), display, 'Cosmetic CSS must cover elements inserted after page load');
  assert.equal(await contents.executeJavaScript("getComputedStyle(document.getElementById('content')).display"),
    'block', 'Article content must remain visible');
}

app.whenReady().then(async () => {
  const normal = getNormalProfile(root);
  normal.settings.set('homepage', targetUrl);
  configure(normal.ses);
  registerIpcHandlers();

  for (const mode of ['ghostery', ...(native.isAvailable() ? ['adblock-rust'] : [])]) {
    for (const incognito of [false, true]) {
      const win = createWindow({ incognito, show: false });
      const { tabManager: manager, profile, adblock, brave } = windowEntryFor({ sender: win.webContents });
      // The same getter object is used by the session bridge and TabManager.
      // Force native absence for the fallback case without replacing any tab,
      // settings, request filtering, cosmetic initialization or CSS injection.
      if (mode === 'ghostery') brave.get = () => null;
      else assert.ok(brave.get(), 'Native engine must build when installed');
      profile.settings.set('homepage', targetUrl);
      const hits = configure(profile.ses);
      hits.length = 0;
      await until(() => manager.activeTab() && !manager.activeTab().loading, 'Initial tab did not load');
      if (manager.activeTab().url !== targetUrl) {
        hits.length = 0;
        await verify(await loadedTab(manager, targetUrl), hits, { blocked: true, hidden: true });
      } else await verify(manager.activeTab(), hits, { blocked: true, hidden: true });

      hits.length = 0;
      await verify(await loadedTab(manager, 'https://adblocktester.pages.dev/fixture'), hits, { blocked: true, hidden: true });

      hits.length = 0;
      await verify(await loadedTab(manager, 'https://unrelated.example/fixture'), hits, { blocked: false, hidden: false });

      profile.settings.set('cosmeticFilteringEnabled', false);
      hits.length = 0;
      await verify(await loadedTab(manager, targetUrl), hits, { blocked: true, hidden: false });
      profile.settings.set('cosmeticFilteringEnabled', true);

      adblock.setSiteEnabled(targetHost, false);
      hits.length = 0;
      await verify(await loadedTab(manager, targetUrl), hits, { blocked: false, hidden: false });
      adblock.setSiteEnabled(targetHost, true);

      profile.settings.set('adBlockEnabled', false);
      adblock.setEnabled(false);
      hits.length = 0;
      await verify(await loadedTab(manager, targetUrl), hits, { blocked: false, hidden: false });
      profile.settings.set('adBlockEnabled', true);
      adblock.setEnabled(true);

      win.destroy();
      if (incognito) await profile.dispose();
      console.log(`PASS ${mode} ${incognito ? 'private' : 'normal'}: all five script paths cancelled; static/dynamic cosmetics, site scope, visible content and protection switches verified`);
    }
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
