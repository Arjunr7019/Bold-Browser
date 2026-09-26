'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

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
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  _cachePath(id) {
    return path.join(this.cacheDir, `${id}.txt`);
  }

  _tempPath(id) {
    return path.join(this.cacheDir, `${id}.txt.tmp`);
  }

  /** Loads whatever is currently cached on disk (last-known-good), for
   * startup before any network update has run. Returns concatenated text
   * of all lists that have a cache file. */
  _readValid(file) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return basicValidate(text).valid ? text : '';
    } catch { return ''; }
  }

  loadCachedText() {
    return this.lists.map((list) => this._readValid(this._cachePath(list.id))).filter(Boolean).join('\n');
  }

  // Choose separately for each list so one cache cannot suppress another list.
  loadAvailableText() {
    return this.lists.map((list) => this._readValid(this._cachePath(list.id)) ||
      (this.resourcesDir ? this._readValid(path.join(this.resourcesDir, 'filterlists', list.id + '.txt')) : '')
    ).filter(Boolean).join('\n');
  }

  needsUpdate(list) {
    if (!this._readValid(this._cachePath(list.id))) return true;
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
      const validation = validate(text);
      if (!validation.valid) throw new Error(validation.reason || 'validation_failed');
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, this._cachePath(list.id));
      this.status.set(list.id, { lastUpdate: new Date().toISOString(), ok: true, source: 'network' });
      return { ok: true };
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

/** A minimal validator: filter-list text should have a reasonable number
 * of recognizable rule lines. Rejects empty/garbage downloads so a bad
 * response never overwrites a working cache — see docs/threat-model.md
 * (CEF project) for the mitigation this pattern mirrors. */
function basicValidate(text) {
  if (!text || text.length < 20) {
    return { valid: false, reason: 'too_short' };
  }
  if (/<(?:!doctype|html|head|body)\b/i.test(text)) return { valid: false, reason: 'html_response' };
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.some((l) => !l.startsWith('!') && !l.startsWith('['))) return { valid: false, reason: 'no_rules' };
  const ruleLike = lines.filter(
    (l) =>
      l.includes('||') ||
      l.includes('##') ||
      l.includes('#@#') ||
      l.startsWith('@@') ||
      l.startsWith('!') ||
      l.startsWith('[')
  );
  if (ruleLike.length < lines.length * 0.5) {
    return { valid: false, reason: 'does_not_look_like_a_filter_list' };
  }
  return { valid: true };
}

module.exports = { FilterListManager, basicValidate, UPDATE_INTERVAL_MS };
