'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const braveEngine = require('../src/main/adblock/braveEngine');

test('mapElectronResourceType: matches adblock-rust cpt_match_type strings exactly', () => {
  // Verified against src/request.rs's cpt_match_type() in brave/adblock-rust —
  // these are NOT arbitrary strings, they must match what the Rust side parses.
  assert.equal(braveEngine.mapElectronResourceType('mainFrame'), 'main_frame');
  assert.equal(braveEngine.mapElectronResourceType('subFrame'), 'sub_frame');
  assert.equal(braveEngine.mapElectronResourceType('stylesheet'), 'stylesheet');
  assert.equal(braveEngine.mapElectronResourceType('script'), 'script');
  assert.equal(braveEngine.mapElectronResourceType('image'), 'image');
  assert.equal(braveEngine.mapElectronResourceType('font'), 'font');
  assert.equal(braveEngine.mapElectronResourceType('object'), 'object');
  assert.equal(braveEngine.mapElectronResourceType('xhr'), 'xhr');
  assert.equal(braveEngine.mapElectronResourceType('ping'), 'ping');
  assert.equal(braveEngine.mapElectronResourceType('cspReport'), 'csp_report');
  assert.equal(braveEngine.mapElectronResourceType('media'), 'media');
  assert.equal(braveEngine.mapElectronResourceType('webSocket'), 'websocket');
  assert.equal(braveEngine.mapElectronResourceType('other'), 'other');
});

test('mapElectronResourceType: unknown types fall back to "other"', () => {
  assert.equal(braveEngine.mapElectronResourceType('somethingNew'), 'other');
  assert.equal(braveEngine.mapElectronResourceType(undefined), 'other');
});

test('cssFromHideSelectors: builds display:none rules from a selector list', () => {
  const css = braveEngine.cssFromHideSelectors(['.ad-banner', '#sidebar-ad']);
  assert.ok(css.includes('.ad-banner { display: none !important; }'));
  assert.ok(css.includes('#sidebar-ad { display: none !important; }'));
});

test('cssFromHideSelectors: empty/missing input returns empty string', () => {
  assert.equal(braveEngine.cssFromHideSelectors([]), '');
  assert.equal(braveEngine.cssFromHideSelectors(null), '');
  assert.equal(braveEngine.cssFromHideSelectors(undefined), '');
});

test('isAvailable: does not throw even when the native module is absent', () => {
  // In this project's dev/test environment, `adblock-rs` was never
  // installed (no network access here — see braveEngine.js's honesty
  // note), so this legitimately exercises the "not available" path.
  // Wherever it actually IS installed, this call still must not throw.
  assert.doesNotThrow(() => braveEngine.isAvailable());
});

test('buildEngine: returns null (not a throw) when the native module is unavailable', () => {
  if (braveEngine.isAvailable()) return; // skip: native module present in this run
  const engine = braveEngine.buildEngine('||example.com^');
  assert.equal(engine, null);
});

test('checkNetworkRequest: returns null for a null engine rather than throwing', () => {
  assert.equal(
    braveEngine.checkNetworkRequest(null, { url: 'https://a.example', sourceUrl: 'https://b.example', resourceType: 'script' }),
    null
  );
});

test('urlCosmeticResources: returns null for a null engine rather than throwing', () => {
  assert.equal(braveEngine.urlCosmeticResources(null, 'https://example.com'), null);
});
