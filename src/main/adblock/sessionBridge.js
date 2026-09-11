'use strict';

/**
 * Attaches ad-blocking to an Electron `session`'s webRequest API.
 * This file is the only place that touches Electron's request APIs for
 * blocking purposes — the engines themselves (adblock/engine.js,
 * adblock/braveEngine.js) stay free of any Electron dependency, matching
 * the CEF sibling project's rule that filtering logic must be independent
 * of browser UI/runtime code.
 *
 * If a Brave adblock-rust engine (braveEngine.js) was successfully built
 * for this profile, its network check is used — it understands full
 * ABP/uBO filter syntax, unlike the hand-rolled AdBlockEngine's subset.
 * If not (native module unavailable, or no filter text was loaded into
 * it), this falls back to the hand-rolled `engine.match()` so ad blocking
 * still works either way. See FILTERS.md for the full picture.
 */

const braveEngine = require('./braveEngine');

const RESOURCE_TYPE_MAP = {
  mainFrame: 'document',
  subFrame: 'iframe',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'other',
  xhr: 'xhr',
  ping: 'other',
  cspReport: 'other',
  media: 'media',
  webSocket: 'websocket',
  other: 'other',
};

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * @param {import('electron').Session} ses
 * @param {import('./engine').AdBlockEngine} engine - hand-rolled fallback engine
 * @param {{ get: () => object|null }} [brave] - object whose get() returns the
 *   current Brave adblock-rust Engine instance for this profile, or null.
 *   Passed as a getter (not the engine directly) so main.js can swap in a
 *   freshly-rebuilt engine after a filter-list update without re-attaching.
 */
function attachAdBlockToSession(ses, engine, brave) {
  ses.webRequest.onBeforeRequest((details, callback) => {
    // details.frame is not always populated for the top-level document
    // request itself; fall back to details.url in that case.
    let topLevelOrigin = details.url;
    try {
      // webContentsId lets us ask Electron for the owning WebContents'
      // current URL, which is the most reliable "top-level site" signal.
      const wc = details.webContentsId
        ? require('electron').webContents.fromId(details.webContentsId)
        : null;
      if (wc && !wc.isDestroyed()) {
        topLevelOrigin = wc.getURL() || details.url;
      }
    } catch {
      // Best-effort; fall back to details.url above.
    }

    const braveEngineInstance = brave ? brave.get() : null;
    if (braveEngineInstance) {
      const shouldBlock = braveEngine.checkNetworkRequest(braveEngineInstance, {
        url: details.url,
        sourceUrl: topLevelOrigin,
        resourceType: braveEngine.mapElectronResourceType(details.resourceType),
        method: details.method,
      });
      if (shouldBlock !== null) {
        callback({ cancel: shouldBlock });
        return;
      }
      // shouldBlock === null means the check itself failed (see
      // checkNetworkRequest's try/catch) — fall through to the
      // hand-rolled engine below rather than failing open silently.
    }

    const resourceType = RESOURCE_TYPE_MAP[details.resourceType] || 'other';
    const requestHost = hostOf(details.url);
    const topHost = hostOf(topLevelOrigin);
    const thirdParty = Boolean(requestHost) && Boolean(topHost) && requestHost !== topHost &&
      !requestHost.endsWith('.' + topHost) && !topHost.endsWith('.' + requestHost);

    const result = engine.match({
      url: details.url,
      resourceType,
      thirdParty,
      topLevelOrigin,
      method: details.method,
    });

    callback({ cancel: result.action === 'block' });
  });
}

module.exports = { attachAdBlockToSession };
