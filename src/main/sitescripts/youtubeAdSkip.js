'use strict';

function isYouTubeHost(host) {
  return ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(host);
}

// Hide only peripheral ad UI. Never conceal playback errors/consent dialogs.
const YOUTUBE_AD_CSS = `
#masthead-ad, ytd-ad-slot-renderer, ytd-display-ad-renderer,
ytd-promoted-sparkles-web-renderer, ytm-companion-ad-renderer,
#related #player-ads, .ytp-ad-overlay-container, .ytp-ad-text-overlay {
  display: none !important;
}
`;

// Serialized as a fixed script and run in the main world at document start.
// This function must remain self-contained: no Node/Electron/page bridge.
function installYouTubeProtection() {
  if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(location.hostname)) return;
  if (window.__boldYouTubeProtection) {
    window.__boldYouTubeProtection.setEnabled(true);
    return;
  }

  let enabled = true;
  const stats = { responsesCleaned: 0, skipClicks: 0, adSeeks: 0 };
  const mediaState = new Map();
  const originalParse = JSON.parse;
  const originalResponseJson = window.Response?.prototype.json;
  const xhrResponse = window.XMLHttpRequest &&
    Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');

  function prunePlayer(value, depth = 0) {
    if (!enabled || !value || typeof value !== 'object') return value;
    // Only known player-response shapes, never a recursive deletion of
    // arbitrary properties from comments, recommendations or other data.
    if (value.videoDetails || value.playabilityStatus || value.playerConfig) {
      let changed = false;
      for (const key of ['adPlacements', 'playerAds', 'adSlots']) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          try { delete value[key]; changed = true; } catch {}
        }
      }
      if (changed) stats.responsesCleaned++;
    }
    if (depth < 2 && value.playerResponse && value.playerResponse !== value) prunePlayer(value.playerResponse, depth + 1);
    return value;
  }

  const parse = function (...args) {
    return prunePlayer(Reflect.apply(originalParse, this, args));
  };
  JSON.parse = parse;

  const responseJson = function (...args) {
    return Reflect.apply(originalResponseJson, this, args).then(prunePlayer);
  };
  if (originalResponseJson) Response.prototype.json = responseJson;

  // XHR responseType=json is parsed by Chromium, bypassing JSON.parse.
  const getResponse = function () {
    const value = Reflect.apply(xhrResponse.get, this, []);
    return this.responseType === 'json' ? prunePlayer(value) : value;
  };
  if (xhrResponse?.get && xhrResponse.configurable) {
    Object.defineProperty(XMLHttpRequest.prototype, 'response', { ...xhrResponse, get: getResponse });
  }

  const initialDescriptor = Object.getOwnPropertyDescriptor(window, 'ytInitialPlayerResponse');
  let initialPlayer = prunePlayer(window.ytInitialPlayerResponse);
  const initialGet = () => initialPlayer;
  if (!initialDescriptor || (initialDescriptor.configurable && 'value' in initialDescriptor)) {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true, enumerable: initialDescriptor?.enumerable ?? true,
      get: initialGet, set(value) { initialPlayer = prunePlayer(value); },
    });
  }

  function visible(element) {
    if (!element || element.getClientRects().length === 0) return false;
    if (element.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function restoreMedia() {
    for (const [video, state] of mediaState) {
      try { video.muted = state.muted; } catch {}
    }
    mediaState.clear();
  }

  function tick() {
    if (!enabled) return;
    try {
      const player = document.querySelector('#movie_player, .html5-video-player');
      if (!player) { restoreMedia(); return; }
      const skip = [...player.querySelectorAll(
        '.ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-slot button'
      )].find((button) => !button.disabled && visible(button));
      const overlay = [...player.querySelectorAll(
        '.ytp-ad-player-overlay-instream-info, .ytp-ad-preview-container'
      )].some(visible);
      const isAd = player.classList.contains('ad-showing') ||
        player.classList.contains('ad-interrupting') || Boolean(skip) || overlay;
      if (!isAd) { restoreMedia(); return; }

      // Never select an unrelated preview/Shorts video elsewhere on the page.
      const video = player.querySelector('video.html5-main-video, video');
      if (video) {
        if (!mediaState.has(video)) mediaState.set(video, { muted: video.muted });
        video.muted = true;
      }
      if (skip) {
        skip.click();
        stats.skipClicks++;
        return;
      }
      if (video && Number.isFinite(video.duration) && video.duration > 0 &&
          video.currentTime < video.duration - 0.05) {
        video.currentTime = video.duration;
        stats.adSeeks++;
      }
    } catch (error) {
      console.debug('[BoldAdSkip] ' + error.message);
    }
  }

  let pendingTick = null;
  function schedule() {
    if (pendingTick !== null || !enabled) return;
    pendingTick = setTimeout(() => { pendingTick = null; tick(); }, 50);
  }
  const observer = new MutationObserver(schedule);
  observer.observe(document, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['class', 'hidden', 'aria-hidden', 'style'] });
  const timer = setInterval(tick, 250);
  document.addEventListener('yt-navigate-finish', schedule);
  document.addEventListener('yt-player-updated', schedule);

  window.__boldYouTubeProtection = {
    stats,
    setEnabled(value) {
      enabled = Boolean(value);
      if (enabled) { prunePlayer(initialPlayer); tick(); }
      else restoreMedia();
    },
    get enabled() { return enabled; },
    stop() {
      enabled = false;
      restoreMedia();
      clearInterval(timer);
      clearTimeout(pendingTick);
      observer.disconnect();
      document.removeEventListener('yt-navigate-finish', schedule);
      document.removeEventListener('yt-player-updated', schedule);
      if (JSON.parse === parse) JSON.parse = originalParse;
      if (originalResponseJson && Response.prototype.json === responseJson) Response.prototype.json = originalResponseJson;
      if (xhrResponse && Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response')?.get === getResponse) {
        Object.defineProperty(XMLHttpRequest.prototype, 'response', xhrResponse);
      }
      if (Object.getOwnPropertyDescriptor(window, 'ytInitialPlayerResponse')?.get === initialGet) {
        Object.defineProperty(window, 'ytInitialPlayerResponse', {
          configurable: true, enumerable: true, writable: true, value: initialPlayer,
        });
      }
      delete window.__boldYouTubeProtection;
    },
  };
  // BFCache pages retain their hooks and resume timers when restored.
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) window.__boldYouTubeProtection?.stop();
  }, { once: true });
  tick();
}

const YOUTUBE_AD_SKIP_JS = '(' + installYouTubeProtection.toString() + ')();';
module.exports = { isYouTubeHost, YOUTUBE_AD_CSS, YOUTUBE_AD_SKIP_JS };
