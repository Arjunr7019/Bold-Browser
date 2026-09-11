'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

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
  constructor({ userDataDir, lists }) {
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
  loadCachedText() {
    const chunks = [];
    for (const list of this.lists) {
      const p = this._cachePath(list.id);
      if (fs.existsSync(p)) {
        chunks.push(fs.readFileSync(p, 'utf8'));
        this.status.set(list.id, {
          ...(this.status.get(list.id) || {}),
          ok: true,
          source: 'cache',
        });
      }
    }
    return chunks.join('\n');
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
  async updateList(list, { validate } = {}) {
    let text;
    try {
      text = await this._download(list.url);
    } catch (err) {
      this.status.set(list.id, {
        lastUpdate: new Date().toISOString(),
        ok: false,
        error: `download_failed: ${err.message}`,
      });
      return { ok: false, error: err.message };
    }

    const validation = validate ? validate(text) : { valid: text.length > 0 };
    if (!validation.valid) {
      this.status.set(list.id, {
        lastUpdate: new Date().toISOString(),
        ok: false,
        error: validation.reason || 'validation_failed',
      });
      return { ok: false, error: validation.reason || 'validation_failed' };
    }

    const tmp = this._tempPath(list.id);
    const dest = this._cachePath(list.id);
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, dest); // atomic on the same filesystem

    this.status.set(list.id, {
      lastUpdate: new Date().toISOString(),
      ok: true,
      source: 'network',
    });
    return { ok: true };
  }

  async updateAll({ validate } = {}) {
    const results = [];
    for (const list of this.lists) {
      results.push({ id: list.id, ...(await this.updateList(list, { validate })) });
    }
    return results;
  }

  getStatus() {
    return Object.fromEntries(this.status);
  }

  _download(url) {
    return new Promise((resolve, reject) => {
      https
        .get(url, (res) => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve(data));
        })
        .on('error', reject);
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
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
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

module.exports = { FilterListManager, basicValidate };
