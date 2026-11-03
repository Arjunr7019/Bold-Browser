'use strict';

const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { createWindow, registerIpcHandlers, windowEntryFor } = require('../src/main/main');
const native = require('../src/main/adblock/braveEngine');
const root = path.join(__dirname, '../build/adblock-smoke/facebook-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('Facebook filter smoke timed out'); app.exit(1); }, 60000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const payload = { data: { viewer: {
  news_feed: { edges: [
    { node: { id: 'organic', message: 'A normal post' }, cursor: 'keep' },
    { category: 'SPONSORED', node: { id: 'feed-ad' }, cursor: 'ad' },
    { node: { id: 'reel-ad', sponsored_data: { ad_id: '123' } } },
    { node: { __typename: 'MarketplaceFeedAdStory', id: 'market-ad' } },
  ], page_info: { end_cursor: 'keep', has_next_page: true } },
  sideFeedUnit: { nodes: [{ __typename: 'AdsSideFeedUnit' }, { id: 'contact' }] },
  instream_video_ads: [{ ad_id: 'video-ad' }],
  video: { playable_url: 'https://video.fixture.test/content.mp4' }, scrubber: { position: 12 },
} } };
const raw = JSON.stringify(payload);
const html = `<!doctype html><title>Facebook fixture</title><script>
window.installedBeforeFirstScript = typeof window.__boldFacebookAdSkip === 'object';
window.initialPayload = JSON.parse(${JSON.stringify(raw)});
window.responses = Promise.all([
  fetch('/api/graphql/').then(r => r.json()),
  fetch('/api/graphql/').then(r => r.text()).then(JSON.parse),
  fetch('/api/graphql/?stream=1').then(r => r.text()).then(t => t.slice(9).split('\\n').map(JSON.parse)[0]),
  new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('GET', '/api/graphql/');
    x.onload = () => resolve(JSON.parse(x.responseText)); x.onerror = reject; x.send(); }),
  new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('GET', '/api/graphql/'); x.responseType = 'json';
    x.onload = () => resolve(x.response); x.onerror = reject; x.send(); })
]);
</script><body><main role="feed">
<div id="organic" role="article"><h3>A friend</h3><a href="/post/1">5 minutes ago</a><p>Normal post</p></div>
<div id="message" role="article"><p data-ad-preview="message"><a href="/ads/about/">Sponsored</a></p></div>
<div id="feedAd" role="article"><a href="/brand" aria-label="Sponsored">Brand</a></div>
<div id="splitAd" role="article"><a href="/brand"><span>Spon</span><span>sored</span></a></div>
<div id="infoAd" role="article"><a href="/ads/about/?id=123">Why am I seeing this ad?</a></div>
<div id="svgAd" role="article"><svg aria-labelledby="sponsorLabel"><title id="sponsorLabel">Sponsored</title></svg></div>
<div id="marketAd" aria-posinset="1"><span aria-label="Patrocinado"></span></div>
</main><aside role="complementary"><a id="sidebarAd" target="rhcad2" href="https://advertiser.test/">Advert</a>
<a id="contact" href="/friend">A friend</a></aside></body>`;

function configure(ses) {
  ses.protocol.handle('https', request => {
    const url = new URL(request.url);
    const api = url.pathname === '/api/graphql/';
    return new Response(api ? (url.search ? 'for (;;);' + raw + '\n' + raw : raw) : html, {
      headers: { 'content-type': api ? 'application/json' : 'text/html', 'cache-control': 'no-store' },
    });
  });
}
app.on('session-created', configure);
async function until(check, message) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
async function loadedTab(manager, url) {
  const tab = manager.createTab(url);
  await once(tab.view.webContents, 'did-finish-load');
  return tab;
}
function assertPayload(value, blocked) {
  const viewer = value.data.viewer;
  assert.equal(viewer.news_feed.edges.length, blocked ? 1 : 4);
  assert.equal(viewer.sideFeedUnit.nodes.length, blocked ? 1 : 2);
  assert.equal('instream_video_ads' in viewer, !blocked);
  assert.equal(viewer.news_feed.edges[0].node.id, 'organic');
  assert.deepEqual(viewer.news_feed.page_info, payload.data.viewer.news_feed.page_info);
  assert.deepEqual(viewer.video, payload.data.viewer.video);
  assert.deepEqual(viewer.scrubber, payload.data.viewer.scrubber);
}
async function verifyDom(contents, hidden) {
  for (const id of ['feedAd', 'splitAd', 'infoAd', 'svgAd', 'marketAd', 'sidebarAd']) {
    await until(() => contents.executeJavaScript(`(getComputedStyle(document.getElementById('${id}')).display === 'none') === ${hidden}`),
      `${id} must be ${hidden ? 'hidden' : 'visible'}`);
  }
  for (const id of ['organic', 'message', 'contact']) {
    assert.notEqual(await contents.executeJavaScript(`getComputedStyle(document.getElementById('${id}')).display`), 'none', `${id} must stay visible`);
  }
}

app.whenReady().then(async () => {
  registerIpcHandlers();
  for (const mode of ['ghostery', ...(native.isAvailable() ? ['adblock-rust'] : [])]) {
    for (const incognito of [false, true]) {
      const win = createWindow({ incognito, show: false });
      const { tabManager: manager, profile, brave } = windowEntryFor({ sender: win.webContents });
      if (mode === 'ghostery') brave.get = () => null;
      else assert.ok(brave.get());
      await until(() => manager.activeTab() && !manager.activeTab().loading, 'Initial tab did not load');
      const tab = await loadedTab(manager, 'https://www.facebook.com/');
      const contents = tab.view.webContents;
      const run = code => contents.executeJavaScript(code);
      const control = code => win.webContents.executeJavaScript(code);
      assert.equal(await run('window.installedBeforeFirstScript'), true);
      assertPayload(await run('window.initialPayload'), true);
      for (const value of await run('window.responses')) assertPayload(value, true);
      await verifyDom(contents, true);
      assert.deepEqual(await run('[typeof window.require, typeof window.boldInternal, typeof globalThis.__boldFacebookAdFilter]'),
        ['undefined', 'undefined', 'undefined'], 'DOM filter state and native APIs must be isolated');

      await run(`const dynamic = document.createElement('div'); dynamic.id = 'dynamic'; dynamic.role = 'article';
        dynamic.style.display = 'flex'; dynamic.innerHTML = '<a href="/brand" aria-label="Sponsored">Brand</a>';
        document.querySelector('main').appendChild(dynamic); history.pushState({}, '', '/reels/123');`);
      await until(() => run("getComputedStyle(document.getElementById('dynamic')).display === 'none'"), 'SPA ad was not hidden');
      await run("document.querySelector('#dynamic a').setAttribute('aria-label', 'A friend');");
      await until(() => run("getComputedStyle(document.getElementById('dynamic')).display === 'flex'"), 'Recycled organic card must regain its original style');

      await control('window.boldBrowser.setSetting("cosmeticFilteringEnabled", false)');
      await verifyDom(contents, false);
      assertPayload(await run(`JSON.parse(${JSON.stringify(raw)})`), true, 'Response filtering works with cosmetics disabled');
      await control('window.boldBrowser.setSetting("cosmeticFilteringEnabled", true)');
      await verifyDom(contents, true);
      for (const method of ['setSiteAdBlockEnabled("www.facebook.com", false)', 'setAdBlockEnabled(false)']) {
        await control('window.boldBrowser.' + method);
        await verifyDom(contents, false);
        await until(async () => (await run(`JSON.parse(${JSON.stringify(raw)})`)).data.viewer.news_feed.edges.length === 4, 'Disabled response hooks must be transparent');
        await control('window.boldBrowser.setSiteAdBlockEnabled("www.facebook.com", true)');
        await control('window.boldBrowser.setAdBlockEnabled(true)');
        await verifyDom(contents, true);
      }
      const unrelated = await loadedTab(manager, 'https://www.facebook.com.unrelated.test/');
      await verifyDom(unrelated.view.webContents, false);
      assert.equal(await unrelated.view.webContents.executeJavaScript('window.installedBeforeFirstScript'), false);
      for (const url of ['https://web.facebook.com/', 'https://m.facebook.com/']) {
        const variant = await loadedTab(manager, url);
        await verifyDom(variant.view.webContents, true);
        assertPayload(await variant.view.webContents.executeJavaScript('window.initialPayload'), true);
      }
      win.destroy();
      if (incognito) await profile.dispose();
      console.log(`PASS Facebook ${mode} ${incognito ? 'private' : 'normal'}: document-start/bootstrap, fetch JSON/text/stream, XHR JSON/text, video metadata, feed/sidebar/SPA DOM, organic content, switches and host isolation`);
    }
  }
  clearTimeout(deadline);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
