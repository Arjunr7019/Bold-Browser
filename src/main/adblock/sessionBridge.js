'use strict';

/**
 * Attaches an AdBlockEngine to an Electron `session`'s webRequest API.
 * This file is the only place that touches Electron's request APIs for
 * blocking purposes — the engine itself (adblock/engine.js) stays free of
 * any Electron dependency, matching the CEF sibling project's rule that
 * the AdBlockEngine module must be independent of browser UI/runtime code.
 */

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
 * @param {import('./adblock/engine').AdBlockEngine} engine
 */
function attachAdBlockToSession(ses, engine) {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const resourceType = RESOURCE_TYPE_MAP[details.resourceType] || 'other';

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
