'use strict';

const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { AdBlockEngine } = require('./engine');

// Full filter syntax when the optional Rust addon cannot load. Reuse only
// the profile switches and counters, never the starter filter parser.
class CompatibleEngine extends AdBlockEngine {
  loadFilterListText(text) {
    this.filters = FiltersEngine.parse(text, { enableCompression: true });
  }

  match({ url, sourceOrigin, topLevelOrigin, resourceType }) {
    const request = Request.fromRawDetails({
      url,
      sourceUrl: sourceOrigin || topLevelOrigin || url,
      type: resourceType === 'iframe' ? 'sub_frame' : resourceType,
    });
    let topHost = '';
    try { topHost = new URL(topLevelOrigin || url).hostname; } catch {}
    if (!this.enabled || !this.isSiteEnabled(topHost) || !this.filters) {
      return { action: 'allow' };
    }
    const result = this.filters.match(request);
    if (result.match) this.stats.recordBlock(topHost);
    return { action: result.match ? 'block' : 'allow' };
  }
}

module.exports = { CompatibleEngine };
