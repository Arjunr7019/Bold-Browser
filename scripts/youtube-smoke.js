'use strict';

// Real sandboxed Chromium preloads against controlled YouTube-origin responses.
// No external requests, sign-in, or changes to the user's browser profile.
const { app, BrowserWindow, session, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { registerYouTubeProtection } = require('../src/main/sitescripts/youtubeProtection');

const root = path.join(__dirname, '../build/adblock-smoke/youtube-' + Date.now());
app.setPath('userData', root);
app.disableHardwareAcceleration();
const entries = new Map();
registerYouTubeProtection(ipcMain, (sender) => entries.get(sender));
const timeout = setTimeout(() => { console.error('YouTube smoke timeout'); app.exit(1); }, 45000);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const player = { videoDetails: { videoId: 'fixture' }, playabilityStatus: { status: 'OK' },
  adPlacements: [{ ad: true }], playerAds: [{ ad: true }], adSlots: [{ ad: true }],
  streamingData: { formats: [{ url: 'https://video.example/content.mp4' }] } };
const html = `<!doctype html><html><head><script>
window.ytInitialPlayerResponse = ${JSON.stringify(player)};
window.atFirstScript = {
  installed: !!window.__boldYouTubeProtection,
  initialAds: 'adSlots' in window.ytInitialPlayerResponse,
  stream: window.ytInitialPlayerResponse.streamingData.formats[0].url,
  parsedAds: 'adSlots' in JSON.parse(${JSON.stringify(JSON.stringify(player))})
};
</script></head><body>
<div id="movie_player" class="html5-video-player">
  <video class="html5-main-video"></video>
  <div class="ytp-ad-skip-button-container" style="display:none"><button class="ytp-ad-skip-button">Skip</button></div>
</div>
<script>
const video = document.querySelector('video');
Object.defineProperty(video, 'duration', { value: 8 });
Object.defineProperty(video, 'currentTime', { value: 0, writable: true });
window.responseChecks = Promise.all([
  fetch('/youtubei/v1/player').then(r => r.json()),
  new Promise((resolve, reject) => { const x = new XMLHttpRequest();
    x.open('GET', '/youtubei/v1/player'); x.responseType = 'json';
    x.onload = () => resolve(x.response); x.onerror = reject; x.send(); })
]).then(values => values.map(v => ({ ads: 'adSlots' in v, stream: v.streamingData.formats[0].url })));
</script></body></html>`;

app.whenReady().then(async () => {
  const ses = session.fromPartition('youtube-fixture');
  await ses.protocol.handle('https', (request) => {
    const api = new URL(request.url).pathname === '/youtubei/v1/player';
    return new Response(api ? JSON.stringify(player) : html, {
      headers: { 'Content-Type': api ? 'application/json' : 'text/html' },
    });
  });

  for (const preload of ['tab-preload.js', 'internal-preload.js']) {
    const settings = { youtubeAdSkipEnabled: true, cosmeticFilteringEnabled: false };
    let siteEnabled = true;
    const entry = { adblock: { enabled: true, isSiteEnabled: () => siteEnabled },
      profile: { settings: { get: (key, fallback) => settings[key] ?? fallback } } };
    const win = new BrowserWindow({ show: false, webPreferences: {
      session: ses, preload: path.join(__dirname, '../src/preload', preload),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    } });
    entries.set(win.webContents, entry);
    win.webContents.on('console-message', (_event, _level, message) => {
      if (message.includes('BoldAdSkip') || message.includes('preload')) console.log(message);
    });
    const run = (code) => win.webContents.executeJavaScript(code);
    await win.loadURL('https://www.youtube.com/watch?v=fixture');
    assert.deepEqual(await run('window.atFirstScript'), { installed: true, initialAds: false,
      parsedAds: false, stream: 'https://video.example/content.mp4' });
    for (const result of await run('window.responseChecks')) {
      assert.equal(result.ads, false, 'fetch and native XHR JSON responses must be cleaned');
      assert.equal(result.stream, 'https://video.example/content.mp4');
    }
    assert.deepEqual(await run('[typeof window.require, typeof window.boldInternal]'), ['undefined', 'undefined']);
    await pause(300);
    assert.equal(await run('document.querySelector("video").currentTime'), 0, 'hidden ad controls must not seek normal content');
    await run('document.getElementById("movie_player").classList.add("ad-showing")');
    await pause(300);
    assert.deepEqual(await run('[document.querySelector("video").currentTime, document.querySelector("video").muted]'), [8, true]);
    await run('document.getElementById("movie_player").classList.remove("ad-showing")');
    await pause(300);
    assert.equal(await run('document.querySelector("video").muted'), false);

    await run('history.pushState({}, "", "/watch?v=second"); window.ytInitialPlayerResponse = {videoDetails:{},adSlots:[1]};');
    assert.equal(await run('"adSlots" in window.ytInitialPlayerResponse'), false);
    siteEnabled = false;
    win.webContents.send('youtube:refreshProtection');
    await pause(100);
    assert.equal(await run('window.__boldYouTubeProtection.enabled'), false);
    assert.equal(await run('JSON.parse(\'{"videoDetails":{},"adSlots":[1]}\').adSlots.length'), 1);
    siteEnabled = true;
    win.webContents.send('youtube:refreshProtection');
    await pause(100);
    assert.equal(await run('window.__boldYouTubeProtection.enabled'), true);

    settings.youtubeAdSkipEnabled = false;
    await win.loadURL('https://www.youtube.com/watch?v=disabled');
    assert.deepEqual(await run('[window.atFirstScript.installed, window.atFirstScript.initialAds]'), [false, true]);
    await win.loadURL('https://example.com/');
    assert.equal(await run('typeof window.__boldYouTubeProtection'), 'undefined');
    entries.delete(win.webContents);
    win.destroy();
    console.log('PASS ' + preload + ': document-start, fetch/XHR, playback fallback, SPA, toggles, isolation');
  }
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, '../youtube-result.json'), JSON.stringify({ ok: true }));
  clearTimeout(timeout);
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => {});
