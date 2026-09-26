'use strict';

/**
 * Attaches ad-blocking to an Electron `session`'s webRequest API.
 * This file is the only place that touches Electron's request APIs for
 * blocking purposes — the engines themselves (adblock/engine.js,
 * adblock/braveEngine.js) stay free of any Electron dependency, matching
 * the CEF sibling project's rule that filtering logic must be independent
 * of browser UI/runtime code.
 *
 * Uses Brave when available and CompatibleEngine (Ghostery) otherwise.
 * Both consume the same full lists. The legacy starter parser is no
 * longer used by the browser. See FILTERS.md.
 */

const braveEngine = require('./braveEngine');

const RESOURCE_TYPE_MAP = {
  mainFrame: 'document',
  subFrame: 'iframe',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'object',
  xhr: 'xhr',
  ping: 'ping',
  cspReport: 'csp_report',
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
 * @param {import('./compatibleEngine').CompatibleEngine} engine - fallback and profile state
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
    let sourceOrigin = '';
    try {
      sourceOrigin = details.frame?.url || details.initiator || details.referrer || '';
      // webContentsId lets us ask Electron for the owning WebContents'
      // current URL, which is the most reliable "top-level site" signal.
      const wc = details.webContents || (details.webContentsId
        ? require('electron').webContents.fromId(details.webContentsId)
        : null);
      if (details.resourceType !== 'mainFrame' && wc && !wc.isDestroyed()) {
        topLevelOrigin = wc.getURL() || details.url;
      } else if (details.resourceType !== 'mainFrame' && sourceOrigin) {
        topLevelOrigin = sourceOrigin;
      }
    } catch {
      // Best-effort; fall back to details.url above.
    }

    const topHost = hostOf(topLevelOrigin);
    if (!engine.enabled || !engine.isSiteEnabled(topHost) || !/^(https?|wss?):/i.test(details.url)) {
      callback({ cancel: false });
      return;
    }
    const braveEngineInstance = brave ? brave.get() : null;
    if (braveEngineInstance) {
      const shouldBlock = braveEngine.checkNetworkRequest(braveEngineInstance, {
        url: details.url,
        sourceUrl: sourceOrigin || topLevelOrigin,
        resourceType: braveEngine.mapElectronResourceType(details.resourceType),
        method: details.method,
      });
      if (shouldBlock !== null) {
        if (shouldBlock) engine.stats.recordBlock(topHost);
        callback({ cancel: shouldBlock });
        return;
      }
      // shouldBlock === null means the check itself failed (see
      // checkNetworkRequest's try/catch) — fall through to the
      // full-syntax fallback below.
    }

    const resourceType = RESOURCE_TYPE_MAP[details.resourceType] || 'other';
    const requestHost = hostOf(details.url);
    const thirdParty = Boolean(requestHost) && Boolean(topHost) && requestHost !== topHost &&
      !requestHost.endsWith('.' + topHost) && !topHost.endsWith('.' + requestHost);

    const result = engine.match({
      url: details.url,
      resourceType,
      thirdParty,
      topLevelOrigin,
      sourceOrigin: sourceOrigin || topLevelOrigin,
      method: details.method,
    });

    callback({ cancel: result.action === 'block' });
  });
}

module.exports = { attachAdBlockToSession };
