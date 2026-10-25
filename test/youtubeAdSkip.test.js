'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isYouTubeHost, YOUTUBE_AD_CSS, YOUTUBE_AD_SKIP_JS } = require('../src/main/sitescripts/youtubeAdSkip');

test('isYouTubeHost: matches youtube.com and www.youtube.com', () => {
  assert.equal(isYouTubeHost('youtube.com'), true);
  assert.equal(isYouTubeHost('www.youtube.com'), true);
});

test('isYouTubeHost: does not match unrelated or lookalike hosts', () => {
  assert.equal(isYouTubeHost('m.youtube.com'), true);
  assert.equal(isYouTubeHost('music.youtube.com'), true);
  assert.equal(isYouTubeHost('www.youtube-nocookie.com'), true);
  assert.equal(isYouTubeHost('youtube.com.evil.example'), false);
  assert.equal(isYouTubeHost('notyoutube.com'), false);
  assert.equal(isYouTubeHost(''), false);
});

const vm = require('node:vm');
const { protectionForFrame, registerYouTubeProtection } = require('../src/main/sitescripts/youtubeProtection');

function page() {
  const video = { muted: false, duration: 120, currentTime: 20 };
  const state = { ad: false, button: null, overlay: null, tick: null, observerDisconnected: false };
  const player = {
    classList: { contains: (name) => name === 'ad-showing' && state.ad },
    querySelector: () => video,
    querySelectorAll: (selector) => selector.includes('skip') ? [state.button].filter(Boolean) : [state.overlay].filter(Boolean),
  };
  const context = vm.createContext({
    location: { hostname: 'www.youtube.com' }, console,
    document: { querySelector: () => player, addEventListener() {}, removeEventListener() {} },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    MutationObserver: class { observe() {} disconnect() { state.observerDisconnected = true; } },
    setInterval: (fn) => { state.tick = fn; return 1; }, clearInterval() {}, setTimeout() {}, clearTimeout() {},
    addEventListener() {},
  });
  vm.runInContext('window = globalThis; Response = class { json() { return Promise.resolve({videoDetails: {}, adSlots: [1], streamingData: {url: "video"}}); } };', context);
  vm.runInContext(YOUTUBE_AD_SKIP_JS, context);
  return { video, state, context, run: (code) => vm.runInContext(code, context) };
}

test('player hooks remove initial/parsed/fetch ad metadata while preserving streams and unrelated data', async () => {
  const p = page();
  assert.equal(p.run('ytInitialPlayerResponse = {videoDetails: {videoId: "x"}, adPlacements: [1], streamingData: {url: "content"}}; ytInitialPlayerResponse.adPlacements'), undefined);
  assert.equal(p.run('ytInitialPlayerResponse.streamingData.url'), 'content');
  assert.equal(p.run('JSON.parse(\'{"playabilityStatus":{},"playerAds":[1]}\').playerAds'), undefined);
  assert.equal(p.run('JSON.parse(\'{"playerResponse":{"videoDetails":{},"adSlots":[1]}}\').playerResponse.adSlots'), undefined);
  assert.equal(p.run('JSON.parse(\'{"adSlots":[1],"message":"unrelated"}\').adSlots.length'), 1);
  assert.equal(p.run('JSON.parse(\'{"n":1}\', (key, value) => key === "n" ? 2 : value).n'), 2);
  const response = await p.run('new Response().json()');
  assert.equal(response.adSlots, undefined);
  assert.equal(response.streamingData.url, 'video');
});

test('hidden ad controls do not seek/mute content; active ads seek and restore original mute state', () => {
  const p = page();
  p.state.button = { getClientRects: () => [], click: () => assert.fail('hidden skip button clicked') };
  p.state.tick();
  assert.equal(p.video.currentTime, 20);
  assert.equal(p.video.muted, false);
  p.state.ad = true;
  p.state.tick();
  assert.equal(p.video.currentTime, 120);
  assert.equal(p.video.muted, true);
  p.state.ad = false;
  p.state.tick();
  assert.equal(p.video.muted, false);
  p.video.muted = true;
  p.state.ad = true;
  p.state.tick();
  p.state.ad = false;
  p.state.tick();
  assert.equal(p.video.muted, true, 'user-muted playback stays muted');
});

test('visible skip buttons are clicked before seeking; disable restores sound and makes hooks transparent', () => {
  const p = page();
  let clicks = 0;
  p.state.button = { getClientRects: () => [1], closest: () => null, click: () => { clicks++; } };
  p.state.tick();
  assert.equal(clicks, 1);
  assert.equal(p.video.currentTime, 20);
  p.run('window.__boldYouTubeProtection.setEnabled(false)');
  assert.equal(p.video.muted, false);
  p.state.tick();
  assert.equal(clicks, 1);
  assert.equal(p.run('JSON.parse(\'{"videoDetails":{},"adSlots":[1]}\').adSlots.length'), 1);
  p.run('window.__boldYouTubeProtection.stop()');
  assert.equal(p.state.observerDisconnected, true);
});

test('protection policy honors global/site/YouTube switches independently of cosmetics', () => {
  const settings = { youtubeAdSkipEnabled: true, cosmeticFilteringEnabled: false };
  const entry = { adblock: { enabled: true, isSiteEnabled: () => true },
    profile: { settings: { get: (key, fallback) => settings[key] ?? fallback } } };
  assert.equal(protectionForFrame('https://www.youtube.com/watch?v=test', entry).enabled, true);
  assert.equal(protectionForFrame('https://www.youtube.com/', entry).css, '');
  for (const url of ['https://youtube.com.evil.test/', 'https://example.com/', 'file://youtube.com/test']) {
    assert.equal(protectionForFrame(url, entry), null);
  }
  settings.youtubeAdSkipEnabled = false;
  assert.equal(protectionForFrame('https://www.youtube.com/', entry).enabled, false);
  settings.youtubeAdSkipEnabled = true;
  entry.adblock.enabled = false;
  assert.equal(protectionForFrame('https://www.youtube.com/', entry).enabled, false);
  entry.adblock.enabled = true;
  entry.adblock.isSiteEnabled = () => false;
  assert.equal(protectionForFrame('https://www.youtube.com/', entry).enabled, false);
});

test('preload IPC rejects unknown tabs and subframes using the actual sender URL', () => {
  let handler;
  registerYouTubeProtection({ on: (_channel, fn) => { handler = fn; } }, () => null);
  const frame = { url: 'https://www.youtube.com/' };
  const event = { senderFrame: frame, sender: { mainFrame: frame, getLastWebPreferences: () => ({ javascript: true }) } };
  handler(event);
  assert.equal(event.returnValue, null);
  registerYouTubeProtection({ on: (_channel, fn) => { handler = fn; } }, () => assert.fail('subframe consulted profile'));
  handler({ ...event, senderFrame: { url: frame.url } });
});

test('synchronous preload IPC sends exactly one reply containing the protection payload', () => {
  let handler;
  const entry = { adblock: { enabled: true, isSiteEnabled: () => true },
    profile: { settings: { get: (_key, fallback) => fallback } } };
  registerYouTubeProtection({ on: (_channel, fn) => { handler = fn; } }, () => entry);
  const frame = { url: 'https://www.youtube.com/' };
  const event = { senderFrame: frame, sender: { mainFrame: frame, getLastWebPreferences: () => ({ javascript: true }) } };
  const replies = [];
  Object.defineProperty(event, 'returnValue', { set(value) { replies.push(value); } });
  handler(event);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].enabled, true);
  assert.equal(replies[0].script, YOUTUBE_AD_SKIP_JS);
});

test('preload IPC does not inject scripts into contents with JavaScript disabled', () => {
  let handler;
  registerYouTubeProtection({ on: (_channel, fn) => { handler = fn; } }, () => assert.fail('disabled contents consulted profile'));
  const frame = { url: 'https://www.youtube.com/' };
  const event = { senderFrame: frame, sender: { mainFrame: frame, getLastWebPreferences: () => ({ javascript: false }) } };
  handler(event);
  assert.equal(event.returnValue, null);
});

test('YOUTUBE_AD_CSS and YOUTUBE_AD_SKIP_JS are non-empty fixed strings', () => {
  // Regression guard: these must stay static/bundled, never built from
  // request input or fetched — see the security note at the top of
  // sitescripts/youtubeAdSkip.js.
  assert.equal(typeof YOUTUBE_AD_CSS, 'string');
  assert.equal(typeof YOUTUBE_AD_SKIP_JS, 'string');
  assert.ok(YOUTUBE_AD_CSS.length > 0);
  assert.ok(YOUTUBE_AD_SKIP_JS.includes('ad-showing'));
});
