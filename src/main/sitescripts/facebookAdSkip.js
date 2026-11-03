'use strict';

const { isFacebookUrl } = require('./facebookAdFilter');

// Fixed document-start script. Only recognizable Facebook ad records inside
// GraphQL/bootstrap data are removed; shared GraphQL requests stay available.
function installFacebookAdSkip() {
  if (!['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com'].includes(location.hostname)) return;
  if (window.__boldFacebookAdSkip) { window.__boldFacebookAdSkip.setEnabled(true); return; }
  let enabled = true;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  function isAd(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.category === 'SPONSORED' || ['MarketplaceFeedAdStory', 'AdsSideFeedUnit', 'SponsoredData'].includes(node.__typename)) return true;
    if (node.sponsored_data && (node.sponsored_data.ad_id || node.sponsored_data.__typename === 'SponsoredData')) return true;
    return false;
  }
  function isAdEntry(entry) {
    const node = entry?.node || entry;
    return isAd(entry) || isAd(node) || isAd(node?.story) ||
      isAd(node?.rendering_strategy?.view_model?.story) || isAd(node?.relay_rendering_strategy?.view_model?.story);
  }
  function prune(value) {
    if (!enabled || !value || typeof value !== 'object') return value;
    // A plain object/string from posts, messages or third-party APIs is not an
    // envelope. Bootstrap require/__bbox and GraphQL data/incremental are.
    if (!value.data && !value.require && !value.__bbox && !value.incremental) return value;
    const pending = [value];
    let visited = 0;
    while (pending.length && visited++ < 50000) {
      const current = pending.pop();
      if (!current || typeof current !== 'object') continue;
      for (const key of Object.keys(current)) {
        let child = current[key];
        if (key === 'viewer' && child && typeof child === 'object') {
          // Known in-stream ad payload; keep the video's stream/scrubber data.
          delete child.instream_video_ads;
        }
        if ((key === 'edges' || key === 'nodes') && Array.isArray(child)) {
          child = current[key] = child.filter(entry => !isAdEntry(entry));
        }
        if (child && typeof child === 'object') pending.push(child);
      }
    }
    return value;
  }
  function graphql(url) {
    try {
      const target = new URL(url, location.href);
      return ['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com'].includes(target.hostname) &&
        /^\/(?:api\/)?graphql(?:\/|$)/.test(target.pathname);
    } catch { return false; }
  }
  function cleanText(text) {
    if (!enabled || typeof text !== 'string' || text.length > 20 * 1024 * 1024) return text;
    // Facebook also streams one JSON envelope per line with an anti-JSON prefix.
    const match = /^(\s*(?:for\s*\(\s*;\s*;\s*\)\s*;\s*)?)([\s\S]*)$/.exec(text);
    return match[1] + match[2].split('\n').map(line => {
      if (!line.trim()) return line;
      try { return stringify(prune(parse(line))); } catch { return line; }
    }).join('\n');
  }
  JSON.parse = function (...args) { return prune(parse.apply(this, args)); };
  if (window.Response) {
    const text = Response.prototype.text;
    const json = Response.prototype.json;
    Response.prototype.text = function (...args) {
      return text.apply(this, args).then(value => graphql(this.url) ? cleanText(value) : value);
    };
    Response.prototype.json = function (...args) {
      return json.apply(this, args).then(value => enabled && graphql(this.url) ? prune(value) : value);
    };
  }
  if (window.XMLHttpRequest) {
    for (const property of ['responseText', 'response']) {
      const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, property);
      if (!descriptor?.get || !descriptor.configurable) continue;
      Object.defineProperty(XMLHttpRequest.prototype, property, { ...descriptor, get() {
        const value = descriptor.get.call(this);
        if (!enabled || !graphql(this.responseURL)) return value;
        return typeof value === 'string' ? cleanText(value) : prune(value);
      } });
    }
  }
  window.__boldFacebookAdSkip = { setEnabled(value) { enabled = Boolean(value); } };
}

const FACEBOOK_AD_SKIP_JS = `(${installFacebookAdSkip.toString()})();`;

function protectionForFrame(url, entry) {
  if (!entry || !isFacebookUrl(url)) return null;
  return { enabled: Boolean(entry.adblock.enabled && entry.adblock.isSiteEnabled(new URL(url).hostname)),
    script: FACEBOOK_AD_SKIP_JS };
}

function registerFacebookProtection(ipcMain, findEntry) {
  ipcMain.on('facebook:getProtection', event => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        event.sender.getLastWebPreferences().javascript === false) {
      event.returnValue = null;
      return;
    }
    event.returnValue = protectionForFrame(event.senderFrame.url, findEntry(event.sender));
  });
}

module.exports = { FACEBOOK_AD_SKIP_JS, protectionForFrame, registerFacebookProtection };
