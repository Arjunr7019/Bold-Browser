'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isYouTubeHost, YOUTUBE_AD_CSS, YOUTUBE_AD_SKIP_JS } = require('../src/main/sitescripts/youtubeAdSkip');

test('isYouTubeHost: matches youtube.com and www.youtube.com', () => {
  assert.equal(isYouTubeHost('youtube.com'), true);
  assert.equal(isYouTubeHost('www.youtube.com'), true);
});

test('isYouTubeHost: does not match unrelated or lookalike hosts', () => {
  assert.equal(isYouTubeHost('m.youtube.com'), false); // mobile excluded, same as the technique this is modeled on
  assert.equal(isYouTubeHost('youtube.com.evil.example'), false);
  assert.equal(isYouTubeHost('notyoutube.com'), false);
  assert.equal(isYouTubeHost(''), false);
});

test('YOUTUBE_AD_CSS and YOUTUBE_AD_SKIP_JS are non-empty fixed strings', () => {
  // Regression guard: these must stay static/bundled, never built from
  // request input or fetched — see the security note at the top of
  // sitescripts/youtubeAdSkip.js.
  assert.equal(typeof YOUTUBE_AD_CSS, 'string');
  assert.equal(typeof YOUTUBE_AD_SKIP_JS, 'string');
  assert.ok(YOUTUBE_AD_CSS.length > 0);
  assert.ok(YOUTUBE_AD_SKIP_JS.includes('ad-showing'));
});
