'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { parseFilters } = require('@ghostery/adblocker');
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// These subscriptions contain tens of thousands of network blockers. Keep an
// absolute floor even if their bundled snapshots are missing or unreadable.
const MIN_BLOCKING_RULES = { easylist: 10000, easyprivacy: 10000 };
const MIN_RETAINED_RULE_FRACTION = 0.5;

/**
 * FilterListManager
 *
 * Responsibilities (mirrors the CEF sibling project's adblock/FilterListManager):
 *  - store which lists are enabled
 *  - download updates
 *  - validate + parse before activating
 *  - atomically replace the on-disk cache (write temp -> rename)
 *  - keep the last-known-good list if a new download is invalid
 *  - expose update status (time, version/hash, ok/error)
 *
 * This does not itself decide blocking — it hands validated filter text to
 * an AdBlockEngine instance via `applyTo(engine)`.
 */
class FilterListManager {
  /**
   * @param {object} opts
   * @param {string} opts.userDataDir - directory for cached filter lists
   * @param {Array<{id: string, url: string}>} opts.lists - configured lists
   */
  constructor({ userDataDir, lists, resourcesDir }) {
    this.resourcesDir = resourcesDir;
    this.pendingUpdate = null;
    this.cacheDir = path.join(userDataDir, 'filterlists');
    this.lists = lists;
    this.status = new Map(); // id -> { lastUpdate, ok, error, ruleCount }
    this.minimumBlockingRulesByList = new Map();
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  _cachePath(id) {
    return path.join(this.cacheDir, `${id}.txt`);
  }

  _tempPath(id) {
    return path.join(this.cacheDir, `${id}.txt.tmp`);
  }

  // Permit normal list churn, but never replace a subscription with a small
  // fragment of the shipped protection. Bundled files are immutable at runtime.
  _minimumBlockingRules(list) {
    if (this.minimumBlockingRulesByList.has(list.id)) return this.minimumBlockingRulesByList.get(list.id);
    let minimum = MIN_BLOCKING_RULES[list.id] || 1;
    if (this.resourcesDir) {
      try {
        const bundled = basicValidate(fs.readFileSync(path.join(this.resourcesDir, 'filterlists', list.id + '.txt'), 'utf8'));
        if (bundled.valid) minimum = Math.max(minimum, Math.ceil(bundled.blockingRuleCount * MIN_RETAINED_RULE_FRACTION));
      } catch {}
    }
    this.minimumBlockingRulesByList.set(list.id, minimum);
    return minimum;
  }

  _readValid(file, list) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return basicValidate(text, { minBlockingRules: this._minimumBlockingRules(list) }).valid ? text : '';
    } catch { return ''; }
  }

  /** Loads validated cached text for startup before any network update. */
  loadCachedText() {
    return this.lists.map((list) => this._readValid(this._cachePath(list.id), list)).filter(Boolean).join('\n');
  }

  // Choose separately for each list so one cache cannot suppress another list.
  loadAvailableText() {
    const texts = this.lists.map((list) => this._readValid(this._cachePath(list.id), list) ||
      (this.resourcesDir ? this._readValid(path.join(this.resourcesDir, 'filterlists', list.id + '.txt'), list) : '')
    );
    // Local host coverage belongs to both engines and must survive downloaded
    // subscription replacements. Keep it separate from the upstream snapshots.
    if (this.resourcesDir) texts.push(this._readValid(
      path.join(this.resourcesDir, 'filterlists', 'bold-supplemental.txt'), { id: 'bold-supplemental' }
    ));
    return texts.filter(Boolean).join('\n');
  }

  needsUpdate(list) {
    if (!this._readValid(this._cachePath(list.id), list)) return true;
    return Date.now() - fs.statSync(this._cachePath(list.id)).mtimeMs >= UPDATE_INTERVAL_MS;
  }

  /** Loads the bundled starter list shipped in resources/filterlists — used
   * only as a fallback before the first successful download ever
   * completes. See resources/filterlists/README.md for its provenance. */
  loadBundledStarterText(resourcesDir) {
    const starterPath = path.join(resourcesDir, 'filterlists', 'starter.txt');
    if (fs.existsSync(starterPath)) {
      return fs.readFileSync(starterPath, 'utf8');
    }
    return '';
  }

  /** Downloads one list, validates it looks like filter-list text, writes
   * to a temp file, then atomically renames over the cache file. Never
   * touches the existing cache file until the new one is fully validated
   * and written. Returns { ok, error?, ruleCount? }. */
  async updateList(list, { validate = basicValidate } = {}) {
    const tmp = this._tempPath(list.id);
    try {
      const text = await this._download(list.url);
      const previous = this._readValid(this._cachePath(list.id), list);
      const minBlockingRules = Math.max(this._minimumBlockingRules(list), previous ?
        Math.ceil(basicValidate(previous).blockingRuleCount * MIN_RETAINED_RULE_FRACTION) : 1);
      const validation = basicValidate(text, { minBlockingRules });
      if (!validation.valid) throw new Error(validation.reason || 'validation_failed');
      // Additional validators may reject a list, but cannot bypass the baseline.
      if (validate !== basicValidate) {
        const additional = await validate(text);
        if (!additional.valid) throw new Error(additional.reason || 'validation_failed');
      }
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, this._cachePath(list.id));
      this.status.set(list.id, { lastUpdate: new Date().toISOString(), ok: true, source: 'network', ruleCount: validation.blockingRuleCount });
      return { ok: true, ruleCount: validation.blockingRuleCount };
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      this.status.set(list.id, { lastUpdate: new Date().toISOString(), ok: false, error: error.message });
      return { ok: false, error: error.message };
    }
  }

  updateAll({ validate = basicValidate, onlyStale = false } = {}) {
    if (this.pendingUpdate) return this.pendingUpdate;
    this.pendingUpdate = Promise.all(this.lists.map(async (list) => {
      if (onlyStale && !this.needsUpdate(list)) return { id: list.id, ok: true, skipped: true };
      return { id: list.id, ...(await this.updateList(list, { validate })) };
    })).finally(() => { this.pendingUpdate = null; });
    return this.pendingUpdate;
  }

  getStatus() {
    return Object.fromEntries(this.status);
  }

  _download(url, redirects = 0) {
    return new Promise((resolve, reject) => {
      if (!url.startsWith('https:')) return reject(new Error('HTTPS required'));
      const request = https.get(url, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
          res.resume();
          if (!res.headers.location || redirects >= 5) return reject(new Error('Invalid/too many redirects'));
          try { resolve(this._download(new URL(res.headers.location, url).href, redirects + 1)); }
          catch (error) { reject(error); }
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode));
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 15 * 1024 * 1024) request.destroy(new Error('Filter list exceeds size limit'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      const deadline = setTimeout(() => request.destroy(new Error('Filter download timed out')), 30000);
      request.on('close', () => clearTimeout(deadline));
      request.on('error', reject);
    });
  }
}

/** Parse with the production engine's full-syntax parser. Comments, cosmetics,
 * exceptions, disabled rules and duplicates cannot pad the blocker count. */
function basicValidate(text, { minBlockingRules = 1 } = {}) {
  if (typeof text !== 'string' || text.length < 20) {
    return { valid: false, reason: 'too_short' };
  }
  if (/<(?:!doctype|html|head|body)\b/i.test(text)) return { valid: false, reason: 'html_response' };
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line =>
    line && !line.startsWith('!') && !line.startsWith('[Adblock') && !/^#\s/.test(line));
  if (!lines.length) return { valid: false, reason: 'no_rules' };
  const parsed = parseFilters(text);
  // Literal prose is accepted by the parser as a substring filter. Require URL
  // or filter structure for the network rules that count toward this safeguard.
  const network = parsed.networkFilters.filter(filter => {
    const pattern = filter.getFilter();
    return !/\s/.test(filter.getHostname()) && (filter.isFullRegex() ||
      (!/\s/.test(pattern) && (filter.hasHostname() || /[./^|*?&=_:%-]/.test(pattern))));
  });
  if (network.length + parsed.cosmeticFilters.length < lines.length * 0.5) {
    return { valid: false, reason: 'does_not_look_like_a_filter_list' };
  }
  const disabled = new Set(network.filter(filter => filter.isBadFilter()).map(filter => filter.getIdWithoutBadFilter()));
  const blockers = new Set(network.filter(filter => !filter.isException() && !filter.isBadFilter() &&
    !filter.isRedirectRule() && !filter.isRemoveParam() && !filter.isCSP() && !filter.isHtmlFilteringRule() &&
    !disabled.has(filter.getId())).map(filter => filter.getId()));
  const blockingRuleCount = blockers.size;
  if (blockingRuleCount < minBlockingRules) return { valid: false, reason: 'insufficient_blocking_rules', blockingRuleCount };
  return { valid: true, blockingRuleCount };
}

module.exports = { FilterListManager, basicValidate, UPDATE_INTERVAL_MS };
