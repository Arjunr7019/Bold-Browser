'use strict';

/**
 * braveEngine.js — optional integration of Brave's adblock-rust engine
 * (npm package `adblock-rs`, https://github.com/brave/adblock-rust).
 *
 * WHY THIS EXISTS: the hand-rolled AdBlockEngine (engine.js) and
 * CosmeticFilterEngine (cosmeticEngine.js) in this project support only a
 * small, self-defined subset of filter syntax (`||domain/path^`,
 * `##selector`). adblock-rust supports the FULL Adblock Plus / uBlock
 * Origin filter syntax — every option, every operator, scriptlet
 * injection, redirect resources — so it can consume real, actively
 * maintained lists (EasyList, EasyPrivacy, uBlock filters) directly,
 * including the specific network and scriptlet rules those lists ship
 * for sites like YouTube. See FILTERS.md for the full picture, including
 * what this does and doesn't solve for in-player video ads.
 *
 * ⚠️ HONESTY NOTE (read before assuming this "just works"): `adblock-rs`
 * is a native Rust module (built via Neon). This project's development
 * environment has no network access, so `npm install` was never run
 * against this dependency and the integration below has NOT been
 * exercised against a real, loaded native module — only checked against
 * the actual published Neon binding source
 * (https://github.com/brave/adblock-rust/blob/master/js/src/lib.rs) and
 * Rust source (request.rs, cosmetic_filter_cache.rs) to get method names,
 * argument order, and JSON field names right. You will need to:
 *   1. `npm install` with network access, and confirm it actually
 *      resolves a working native binary for your OS/arch (or has a Rust
 *      toolchain available to build one).
 *   2. Very likely run `npx @electron/rebuild` (already wired as this
 *      project's `postinstall` script) so the native module is built
 *      against Electron's own Node/V8 ABI, not your system Node's — a
 *      native addon built for one will generally fail to load in the
 *      other.
 * Every call into the native module is wrapped in try/catch specifically
 * because of this: if it fails to load or throws for any reason, callers
 * fall back to the original hand-rolled engines rather than crashing or
 * silently blocking nothing. See main.js's setupAdBlockForProfile.
 */

let nativeModule = null;
let loadAttempted = false;
let loadError = null;

function loadNative() {
  if (loadAttempted) return nativeModule;
  loadAttempted = true;
  try {
    // eslint-disable-next-line global-require
    nativeModule = require('adblock-rs');
  } catch (err) {
    loadError = err;
    nativeModule = null;
  }
  return nativeModule;
}

function isAvailable() {
  return loadNative() !== null;
}

function getLoadError() {
  return loadError;
}

// Electron's webRequest `resourceType` -> the exact strings adblock-rust's
// `cpt_match_type()` (src/request.rs) recognizes. Verified against the
// published Rust source, not guessed — getting this wrong would silently
// break every $script/$image/$xhr-scoped rule.
const RESOURCE_TYPE_MAP = {
  mainFrame: 'main_frame',
  subFrame: 'sub_frame',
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

function mapElectronResourceType(electronResourceType) {
  return RESOURCE_TYPE_MAP[electronResourceType] || 'other';
}

/**
 * Builds a FilterSet + Engine from raw filter-list text (any mix of
 * network + cosmetic rules, standard ABP/uBO syntax). Returns null if the
 * native module isn't available or construction fails — never throws.
 *
 * @param {string} filterText
 * @param {{resources?: Array<object>}} [opts] - optional uBO-format
 *   resources (scriptlets/redirects) to register via `useResources`, so
 *   that `injected_script` in urlCosmeticResources() can be non-empty.
 *   See loadUBlockResourcesFromDisk() — not bundled by default (see
 *   FILTERS.md for why).
 */
function buildEngine(filterText, opts = {}) {
  const native = loadNative();
  if (!native) return null;
  try {
    const filterSet = new native.FilterSet(false);
    filterSet.addFilters(filterText || '');
    const engine = new native.Engine(filterSet);
    if (opts.resources && opts.resources.length > 0) {
      engine.useResources(opts.resources);
    }
    return engine;
  } catch (err) {
    loadError = err;
    return null;
  }
}

/**
 * @param {object} engine - an Engine from buildEngine()
 * @param {{url: string, sourceUrl: string, resourceType: string, method?: string}} request
 * @returns {boolean|null} true = block, false = allow, null = check failed (caller should fall back)
 */
function checkNetworkRequest(engine, { url, sourceUrl, resourceType, method }) {
  if (!engine) return null;
  try {
    return engine.check(url, sourceUrl || url, resourceType, method || '');
  } catch {
    return null;
  }
}

/**
 * @param {object} engine
 * @param {string} url
 * @returns {{hide_selectors: string[], injected_script: string, exceptions: string[], generichide: boolean}|null}
 *   Raw shape from adblock-rust's UrlSpecificResources (field names are
 *   exactly as adblock-rust serializes them — snake_case, verified
 *   against cosmetic_filter_cache.rs, not renamed here since callers
 *   should treat this as adblock-rust's own contract). Returns null on
 *   any failure.
 */
function urlCosmeticResources(engine, url) {
  if (!engine) return null;
  try {
    const result = engine.urlCosmeticResources(url);
    // The native binding returns Sets serialized as JSON arrays via
    // JSON.stringify/parse (see json_ffi in lib.rs) — normalize in case
    // any field arrives as something else unexpected.
    return {
      hide_selectors: Array.isArray(result.hide_selectors) ? result.hide_selectors : [],
      injected_script: typeof result.injected_script === 'string' ? result.injected_script : '',
      exceptions: Array.isArray(result.exceptions) ? result.exceptions : [],
      generichide: Boolean(result.generichide),
    };
  } catch {
    return null;
  }
}

/** Pure formatting helper — builds the same kind of `display: none
 * !important` stylesheet text as cosmeticEngine.js's cssForHost, from a
 * list of hide_selectors. Kept separate and pure so it's directly
 * unit-testable without the native module loaded. */
function cssFromHideSelectors(hideSelectors) {
  if (!hideSelectors || hideSelectors.length === 0) return '';
  return hideSelectors.map((s) => `${s} { display: none !important; }`).join('\n');
}

/**
 * Optional: load uBlock-Origin-format resource files (scriptlets +
 * redirects) from local disk paths, via the native module's own
 * `uBlockResources()` helper. NOT called by default anywhere in this
 * project — no such files are bundled (see FILTERS.md for why: they'd
 * need to be fetched from the uBlock Origin repository, tracked for
 * license/attribution, and kept up to date, which this offline
 * environment can't verify or do responsibly). Wire this up yourself if
 * you want scriptlet injection (`injected_script`) to actually be
 * populated — without it, urlCosmeticResources() will still work for
 * `hide_selectors`, just never for `injected_script`.
 */
function loadUBlockResourcesFromDisk(webAccessibleResourceDir, redirectResourcesPath, scriptletsPath) {
  const native = loadNative();
  if (!native) return null;
  try {
    return native.uBlockResources(webAccessibleResourceDir, redirectResourcesPath, scriptletsPath);
  } catch (err) {
    loadError = err;
    return null;
  }
}

module.exports = {
  isAvailable,
  getLoadError,
  buildEngine,
  checkNetworkRequest,
  urlCosmeticResources,
  cssFromHideSelectors,
  mapElectronResourceType,
  loadUBlockResourcesFromDisk,
};
