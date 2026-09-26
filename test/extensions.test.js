'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { popupUrlFor, iconUrlFor } = require('../src/main/extensions');

test('popupUrlFor: reads MV3 action.default_popup', () => {
  const ext = { id: 'abc123', manifest: { action: { default_popup: 'popup.html' } } };
  assert.equal(popupUrlFor(ext), 'chrome-extension://abc123/popup.html');
});

test('popupUrlFor: reads MV2 browser_action.default_popup', () => {
  const ext = { id: 'abc123', manifest: { browser_action: { default_popup: 'ui/popup.html' } } };
  assert.equal(popupUrlFor(ext), 'chrome-extension://abc123/ui/popup.html');
});

test('popupUrlFor: returns null when no popup is declared', () => {
  assert.equal(popupUrlFor({ id: 'abc123', manifest: {} }), null);
  assert.equal(popupUrlFor({ id: 'abc123', manifest: { action: {} } }), null);
});

test('iconUrlFor: prefers action.default_icon (string form)', () => {
  const ext = { id: 'abc123', manifest: { action: { default_icon: 'icon.png' }, icons: { '48': 'other.png' } } };
  assert.equal(iconUrlFor(ext), 'chrome-extension://abc123/icon.png');
});

test('iconUrlFor: handles action.default_icon as a size map', () => {
  const ext = { id: 'abc123', manifest: { action: { default_icon: { '16': 'i16.png', '32': 'i32.png' } } } };
  assert.equal(iconUrlFor(ext), 'chrome-extension://abc123/i32.png');
});

test('iconUrlFor: falls back to top-level manifest.icons when no action icon', () => {
  const ext = { id: 'abc123', manifest: { icons: { '16': 'i16.png', '48': 'i48.png' } } };
  assert.equal(iconUrlFor(ext), 'chrome-extension://abc123/i48.png');
});

test('iconUrlFor: returns null when the manifest has no icons at all', () => {
  assert.equal(iconUrlFor({ id: 'abc123', manifest: {} }), null);
});
