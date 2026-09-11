'use strict';

/**
 * AdBlockEngine — deliberately independent of Electron/browser code.
 *
 * match(requestContext) -> { action: 'block'|'allow', reason, ruleId? }
 *
 * requestContext:
 *   {
 *     url: string,            // full request URL
 *     sourceOrigin: string,   // origin of the frame making the request
 *     topLevelOrigin: string, // origin of the top-level page
 *     resourceType: string,   // 'document'|'script'|'stylesheet'|'image'|
 *                              // 'font'|'media'|'websocket'|'xhr'|'iframe'|'other'
 *     thirdParty: boolean,
 *     method: string,
 * }
 *
 * This mirrors the RequestContext/MatchResult shape used by the CEF/C++
 * version of Bold Browser (see the bold-browser (CEF) project's
 * docs/architecture.md) so the two implementations stay conceptually
 * compatible even though the runtime differs.
 *
 * Supported rule syntax (subset of established adblock filter syntax):
 *   ||domain.tld^              -- block requests to this domain and subdomains
 *   ||domain.tld/path^         -- block only requests whose path starts with /path
 *   ||domain.tld^$third-party  -- block only when third-party
 *   ||domain.tld^$script,image -- block only for these resource types
 *   @@||domain.tld^            -- exception (never block this domain)
 *   ! comment                  -- ignored
 *   [Adblock Plus ...] header  -- ignored
 *
 * This is intentionally a subset, not a full uBlock/ABP-syntax
 * implementation — extending it (regex rules, cosmetic selectors, more
 * options) is future-milestone work, same as the CEF version's
 * FilterParser/RuleMatcher split.
 *
 * Known limitation (see FILTERS.md): sites that serve ads from the same
 * domain/CDN as their real content — YouTube's in-player video ads being
 * the canonical example — cannot be reliably blocked by domain-only
 * rules, since the ad and the content share a host. Path-prefix matching
 * (above) reaches the *request* endpoints for ads (e.g. tracking/ad-manifest
 * calls under youtube.com), but the actual ad video segments are served
 * from the same googlevideo.com CDN paths as regular video and are not
 * blockable this way without breaking playback. This is a fundamental
 * limitation of request-level blocking, not specific to this engine —
 * even full-scale ad blockers fight this on an ongoing basis.
 */

class FilterRule {
  constructor({ domain, pathPrefix, raw, isException, resourceTypes, thirdPartyOnly }) {
    this.domain = domain; // lowercase, no wildcards for this subset
    this.pathPrefix = pathPrefix || null; // e.g. '/pagead/' — null means "any path"
    this.raw = raw;
    this.isException = isException;
    this.resourceTypes = resourceTypes; // Set<string> | null (null = all types)
    this.thirdPartyOnly = thirdPartyOnly;
  }
}

/** Parses one line of filter-list text into a FilterRule, or null if the
 * line is a comment, header, or unsupported syntax. */
function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('!')) return null; // comment
  if (trimmed.startsWith('[')) return null; // e.g. [Adblock Plus 2.0]

  let isException = false;
  let body = trimmed;
  if (body.startsWith('@@')) {
    isException = true;
    body = body.slice(2);
  }

  // ||domain.tld[/path]^[$options] — path is optional; when present it's
  // matched as a prefix against the request's pathname (see findBlockRule).
  const match = /^\|\|([a-z0-9.\-*]+)(\/[^^$]*)?\^(\$(.+))?$/i.exec(body);
  if (!match) return null;

  const domain = match[1].toLowerCase();
  const pathPrefix = match[2] || null;
  const optionsRaw = match[4];

  let resourceTypes = null;
  let thirdPartyOnly = false;

  if (optionsRaw) {
    const opts = optionsRaw.split(',').map((o) => o.trim().toLowerCase());
    const typeOpts = opts.filter((o) => o !== 'third-party');
    if (opts.includes('third-party')) thirdPartyOnly = true;
    if (typeOpts.length > 0) resourceTypes = new Set(typeOpts);
  }

  return new FilterRule({ domain, pathPrefix, raw: trimmed, isException, resourceTypes, thirdPartyOnly });
}

/** Parses full filter-list text into { blockRules, exceptionRules }. */
function parseFilterList(text) {
  const blockRules = [];
  const exceptionRules = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const rule = parseLine(line);
    if (!rule) continue;
    if (rule.isException) exceptionRules.push(rule);
    else blockRules.push(rule);
  }
  return { blockRules, exceptionRules };
}

/** True if `host` equals `domain` or is a subdomain of it. */
function hostMatchesDomain(host, domain) {
  if (host === domain) return true;
  return host.endsWith('.' + domain);
}

function extractHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function extractPath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/**
 * Indexed database: rules bucketed by their registrable-ish domain suffix
 * so lookup doesn't scan the whole list per request. Simple approach:
 * bucket by the rule domain string itself, and on lookup walk the
 * request host's parent-domain chain (a.b.example.com -> b.example.com ->
 * example.com) checking each bucket. This keeps matching close to O(depth
 * of hostname) instead of O(number of rules).
 */
class FilterDatabase {
  constructor(blockRules, exceptionRules) {
    this.blockIndex = new Map(); // domain -> FilterRule[]
    this.exceptionIndex = new Map();
    for (const r of blockRules) this._index(this.blockIndex, r);
    for (const r of exceptionRules) this._index(this.exceptionIndex, r);
    this.ruleCount = blockRules.length;
    this.exceptionCount = exceptionRules.length;
  }

  _index(map, rule) {
    if (!map.has(rule.domain)) map.set(rule.domain, []);
    map.get(rule.domain).push(rule);
  }

  /** Yields candidate rules for a host by walking its domain-suffix chain. */
  *_candidates(map, host) {
    const parts = host.split('.');
    for (let i = 0; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join('.');
      const bucket = map.get(suffix);
      if (bucket) yield* bucket;
    }
  }

  findBlockRule(host, resourceType, thirdParty, pathname) {
    for (const rule of this._candidates(this.blockIndex, host)) {
      if (!hostMatchesDomain(host, rule.domain)) continue;
      if (rule.thirdPartyOnly && !thirdParty) continue;
      if (rule.resourceTypes && !rule.resourceTypes.has(resourceType)) continue;
      if (rule.pathPrefix && !(pathname || '').startsWith(rule.pathPrefix)) continue;
      return rule;
    }
    return null;
  }

  hasException(host) {
    for (const rule of this._candidates(this.exceptionIndex, host)) {
      if (hostMatchesDomain(host, rule.domain)) return rule;
    }
    return null;
  }
}

class BlockStats {
  constructor() {
    this.totalBlocked = 0;
    this.blockedByHost = new Map(); // top-level host -> count
  }

  recordBlock(topLevelHost) {
    this.totalBlocked += 1;
    this.blockedByHost.set(
      topLevelHost,
      (this.blockedByHost.get(topLevelHost) || 0) + 1
    );
  }

  countFor(topLevelHost) {
    return this.blockedByHost.get(topLevelHost) || 0;
  }

  reset() {
    this.totalBlocked = 0;
    this.blockedByHost.clear();
  }
}

class AdBlockEngine {
  constructor() {
    this.db = new FilterDatabase([], []);
    this.stats = new BlockStats();
    this.enabled = true;
    // Per-site opt-out (Shields-style): hosts here are never blocked
    // regardless of filter rules, even when the engine is globally enabled.
    this.siteExceptions = new Set();
  }

  /** Atomically replace the active filter database. Never call this with
   * unparsed/unvalidated text — see FilterListManager. */
  loadFilterListText(text) {
    const { blockRules, exceptionRules } = parseFilterList(text);
    // "Atomic swap": build the new index fully before assigning, so a
    // parse error above throws before this.db is ever touched.
    this.db = new FilterDatabase(blockRules, exceptionRules);
    return { ruleCount: this.db.ruleCount, exceptionCount: this.db.exceptionCount };
  }

  setEnabled(enabled) {
    this.enabled = enabled;
  }

  setSiteEnabled(topLevelHost, enabled) {
    if (enabled) this.siteExceptions.delete(topLevelHost);
    else this.siteExceptions.add(topLevelHost);
  }

  isSiteEnabled(topLevelHost) {
    return !this.siteExceptions.has(topLevelHost);
  }

  /**
   * Pure decision function — no Electron/network calls, fully unit
   * testable. See docs/architecture.md "AdBlockEngine (isolated by
   * design)" in the CEF sibling project for the equivalent contract.
   */
  match(requestContext) {
    const { url, resourceType, thirdParty, topLevelOrigin } = requestContext;
    const host = extractHost(url);
    const pathname = extractPath(url);
    const topLevelHost = extractHost(topLevelOrigin || url);

    if (!this.enabled) {
      return { action: 'allow', reason: 'engine_disabled' };
    }
    if (!this.isSiteEnabled(topLevelHost)) {
      return { action: 'allow', reason: 'site_exception', ruleId: topLevelHost };
    }
    if (!host) {
      return { action: 'allow', reason: 'unparseable_url' };
    }
    if (this.db.hasException(host)) {
      return { action: 'allow', reason: 'list_exception' };
    }

    const rule = this.db.findBlockRule(host, resourceType, thirdParty, pathname);
    if (rule) {
      this.stats.recordBlock(topLevelHost);
      return { action: 'block', reason: 'matched_rule', ruleId: rule.raw };
    }

    return { action: 'allow', reason: 'no_match' };
  }
}

module.exports = {
  AdBlockEngine,
  FilterDatabase,
  FilterRule,
  BlockStats,
  parseFilterList,
  parseLine,
  hostMatchesDomain,
};
