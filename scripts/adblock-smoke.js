'use strict';

// Run with Electron, using only a local HTTP server and an isolated profile.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { CompatibleEngine } = require('../src/main/adblock/compatibleEngine');
const { FilterListManager } = require('../src/main/adblock/filterListManager');
const { attachAdBlockToSession } = require('../src/main/adblock/sessionBridge');
const native = require('../src/main/adblock/braveEngine');
const reportedHosts = require('../test/fixtures/reportedAdHosts');
const reportedPaths = require('../test/fixtures/reportedAdPaths');
const reportedTargets = [...reportedHosts.map(host => host + '/probe.js'),
  ...reportedPaths.flatMap(endpoint => [endpoint, endpoint + '?probe=1', endpoint + '/probe.js'])];

const root = path.join(__dirname, '../build/adblock-smoke', String(Date.now()));
app.setPath('userData', root);
app.disableHardwareAcceleration();
const deadline = setTimeout(() => { console.error('Smoke test timed out'); app.exit(1); }, 45000);
let server;

app.whenReady().then(async () => {
  let adHits = 0;
  server = http.createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/ads-probe.js') adHits++;
    response.setHeader('Content-Type', request.url.endsWith('.js') ? 'text/javascript' : 'text/html');
    response.end(request.url.endsWith('.js') ? 'window.probeLoaded = true;' : '<!doctype html><title>Adblock smoke</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const flm = new FilterListManager({ userDataDir: root, resourcesDir: path.join(__dirname, '../resources'),
    lists: [{ id: 'easylist' }, { id: 'easyprivacy' }] });
  const text = flm.loadAvailableText() + '\n/ads-probe.js$script';
  const rust = native.buildEngine(text);
  if (process.argv.includes('--require-native')) {
    assert.ok(rust, 'Rust engine required: ' + (native.getLoadError()?.message || 'engine unavailable'));
  }

  for (const partition of ['persist:smoke-normal', 'smoke-private']) {
    const ses = session.fromPartition(partition);
    const engine = new CompatibleEngine();
    engine.loadFilterListText(text);
    attachAdBlockToSession(ses, engine, { get: () => rust });
    const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true } });
    await win.loadURL(url);
    const probe = () => win.webContents.executeJavaScript(`new Promise(resolve => {
      const script = document.createElement('script');
      script.src = '/ads-probe.js';
      script.onload = () => resolve('loaded');
      script.onerror = () => resolve('blocked');
      document.head.appendChild(script);
    })`);
    const before = adHits;
    assert.equal(await probe(), 'blocked');
    assert.equal(adHits, before, 'blocked request must never reach the server');
    assert.equal(engine.stats.countFor('127.0.0.1'), 1);
    engine.setSiteEnabled('127.0.0.1', false);
    assert.equal(await probe(), 'loaded');
    engine.setSiteEnabled('127.0.0.1', true);
    engine.setEnabled(false);
    assert.equal(await probe(), 'loaded');
    engine.setEnabled(true);
    assert.equal(await probe(), 'blocked');
    assert.equal(engine.stats.totalBlocked, 2);
    win.destroy();
    console.log(`PASS ${partition}: Chromium cancellation, counters, site/global switches`);
  }

  // Serve HTTPS fixtures through Chromium's protocol handler. Allowed probes
  // load locally, so DNS, TLS and remote server errors cannot fake a block.
  for (const [mode, nativeEngine] of [['ghostery', null], ...(rust ? [['adblock-rust', rust]] : [])]) {
    for (const partition of [`persist:hosts-${mode}`, `hosts-private-${mode}`]) {
      const ses = session.fromPartition(partition);
      const hits = [];
      ses.protocol.handle('https', request => {
        hits.push(new URL(request.url).hostname);
        return new Response('window.hostProbeLoaded = true;', { headers: { 'content-type': 'text/javascript' } });
      });
      const engine = new CompatibleEngine();
      engine.loadFilterListText(text);
      attachAdBlockToSession(ses, engine, { get: () => nativeEngine });
      const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true } });
      await win.loadURL(url);
      const probe = target => win.webContents.executeJavaScript(`new Promise(resolve => {
        const script = document.createElement('script');
        script.src = 'https://' + ${JSON.stringify(target)};
        script.onload = () => { script.remove(); resolve('loaded'); };
        script.onerror = () => { script.remove(); resolve('blocked'); };
        document.head.appendChild(script);
      })`);
      assert.equal(await probe('allowed.example/probe.js'), 'loaded', 'The HTTPS fixture must actually load when allowed');
      for (const endpoint of reportedPaths) {
        const { hostname } = new URL('https://' + endpoint);
        for (const target of [hostname + '/', hostname + '/feed', endpoint + '-other']) {
          assert.equal(await probe(target), 'loaded', `Unrelated path: ${target}`);
        }
      }
      hits.length = 0;
      for (const target of reportedTargets) assert.equal(await probe(target), 'blocked', target);
      assert.deepEqual(hits, [], 'Blocked hosts must never reach their protocol handlers');
      assert.equal(engine.stats.totalBlocked, reportedTargets.length);
      engine.setSiteEnabled('127.0.0.1', false);
      for (const target of reportedTargets) assert.equal(await probe(target), 'loaded', `Disabled site: ${target}`);
      engine.setSiteEnabled('127.0.0.1', true);
      engine.setEnabled(false);
      for (const target of reportedTargets) assert.equal(await probe(target), 'loaded', `Disabled globally: ${target}`);
      assert.equal(engine.stats.totalBlocked, reportedTargets.length);
      win.destroy();
      ses.protocol.unhandle('https');
      console.log(`PASS ${partition}: ${reportedHosts.length} hosts and ${reportedPaths.length} path endpoints cancelled before dispatch; unrelated paths and site/global switches honored`);
    }
  }
  console.log(`PASS engine=${rust ? 'adblock-rust' : 'ghostery'}; bundled lists loaded without network`);
  fs.writeFileSync(path.join(root, '../result.json'), JSON.stringify({ ok: true, engine: rust ? 'adblock-rust' : 'ghostery' }));
  clearTimeout(deadline);
  server.close();
  app.exit(0);
}).catch((error) => {
  console.error(error);
  server?.close();
  app.exit(1);
});

app.on('window-all-closed', () => {});
