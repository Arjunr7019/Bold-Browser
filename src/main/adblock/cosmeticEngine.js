'use strict';

/**
 * CosmeticFilterEngine (Phase 8) — hides leftover empty ad containers that
 * network blocking alone leaves behind. Deliberately isolated from
 * adblock/engine.js (network rules): different rule syntax, different
 * data, different application point (CSS injection, not request
 * cancellation). Pure and unit-testable, same as the network engine.
 *
 * Rule syntax (subset of established cosmetic-filter syntax):
 *   ##selector              -- hide `selector` on every site
 *   domain.tld##selector    -- hide `selector` only on domain.tld (+ subdomains)
 *   domain.tld#@#selector   -- exception: never hide `selector` on domain.tld
 *   ! comment                -- ignored
 *
 * Safety: this engine only ever produces CSS selector text for a
 * `display: none !important` stylesheet. It never produces or executes
 * JavaScript — the spec explicitly warns against injecting arbitrary
 * unsafe JavaScript for cosmetic filtering, so the output type is
 * structurally limited to CSS.
 */

class CosmeticRule {
  constructor({ domain, selector, isException }) {
    this.domain = domain; // null = applies to all sites (generic rule)
    this.selector = selector;
    this.isException = isException;
  }
}

function parseCosmeticLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('!') || trimmed.startsWith('[')) return null;

  // Exception: domain#@#selector
  let exceptionMatch = /^([a-z0-9.,\-]*)#@#(.+)$/i.exec(trimmed);
  if (exceptionMatch) {
    const domains = exceptionMatch[1] ? exceptionMatch[1].split(',') : [null];
    return domains.map(
      (d) => new CosmeticRule({ domain: d ? d.toLowerCase() : null, selector: exceptionMatch[2].trim(), isException: true })
    );
  }

  // Block: [domain[,domain2]]##selector  or  ##selector (generic)
  let blockMatch = /^([a-z0-9.,\-]*)##(.+)$/i.exec(trimmed);
  if (blockMatch) {
    const domains = blockMatch[1] ? blockMatch[1].split(',') : [null];
    return domains.map(
      (d) => new CosmeticRule({ domain: d ? d.toLowerCase() : null, selector: blockMatch[2].trim(), isException: false })
    );
  }

  return null;
}

function parseCosmeticList(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseCosmeticLine(line);
    if (parsed) rules.push(...parsed);
  }
  return rules;
}

function hostMatchesDomain(host, domain) {
  if (host === domain) return true;
  return host.endsWith('.' + domain);
}

/** Very small CSS-selector sanity check — rejects obviously unsafe or
 * malformed input before it's ever concatenated into a stylesheet, so a
 * corrupt/malicious list can't smuggle in something other than a
 * selector (e.g. a `}` that breaks out of the rule body). */
function isPlausibleSelector(selector) {
  if (!selector || selector.length > 300) return false;
  if (selector.includes('{') || selector.includes('}')) return false;
  if (selector.includes('<') || selector.includes('>')) return false;
  return true;
}

class CosmeticFilterEngine {
  constructor() {
    this.genericRules = []; // apply everywhere
    this.domainRules = new Map(); // domain -> CosmeticRule[]
    this.exceptions = new Map(); // domain (or null=generic) -> Set<selector>
  }

  loadListText(text) {
    const rules = parseCosmeticList(text);
    const genericRules = [];
    const domainRules = new Map();
    const exceptions = new Map();

    for (const rule of rules) {
      if (!isPlausibleSelector(rule.selector)) continue;
      if (rule.isException) {
        const key = rule.domain || '*';
        if (!exceptions.has(key)) exceptions.set(key, new Set());
        exceptions.get(key).add(rule.selector);
        continue;
      }
      if (rule.domain === null) {
        genericRules.push(rule);
      } else {
        if (!domainRules.has(rule.domain)) domainRules.set(rule.domain, []);
        domainRules.get(rule.domain).push(rule);
      }
    }

    // Swap in one shot, same "fully built before assigning" pattern as
    // the network engine's FilterDatabase.
    this.genericRules = genericRules;
    this.domainRules = domainRules;
    this.exceptions = exceptions;
    return { genericCount: genericRules.length, domainRuleCount: domainRules.size };
  }

  /** Returns the list of CSS selectors that should be hidden for `host`,
   * after applying exceptions. Does not touch Electron/CSS injection —
   * that's the caller's job (see tabManager's use of this). */
  selectorsForHost(host) {
    if (!host) return [];
    const selectors = new Set();

    for (const rule of this.genericRules) selectors.add(rule.selector);

    for (const [domain, rules] of this.domainRules) {
      if (hostMatchesDomain(host, domain)) {
        for (const rule of rules) selectors.add(rule.selector);
      }
    }

    // Remove anything excepted, generically or for this host's domain chain.
    const genericExceptions = this.exceptions.get('*');
    if (genericExceptions) for (const s of genericExceptions) selectors.delete(s);

    for (const [domain, sels] of this.exceptions) {
      if (domain === '*') continue;
      if (hostMatchesDomain(host, domain)) {
        for (const s of sels) selectors.delete(s);
      }
    }

    return Array.from(selectors);
  }

  /** Builds the actual CSS text to inject for a host, or '' if nothing
   * applies. Kept separate from selectorsForHost so tests can assert on
   * the selector list without depending on CSS formatting. */
  cssForHost(host) {
    const selectors = this.selectorsForHost(host);
    if (selectors.length === 0) return '';
    return selectors.map((s) => `${s} { display: none !important; }`).join('\n');
  }
}

module.exports = {
  CosmeticFilterEngine,
  CosmeticRule,
  parseCosmeticLine,
  parseCosmeticList,
  isPlausibleSelector,
  hostMatchesDomain,
};
