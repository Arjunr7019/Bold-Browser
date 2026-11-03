'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { isFacebookUrl } = require('../src/main/sitescripts/facebookAdFilter');
const { FACEBOOK_AD_SKIP_JS, protectionForFrame, registerFacebookProtection } = require('../src/main/sitescripts/facebookAdSkip');

function page() {
  const context = vm.createContext({ location: { hostname: 'www.facebook.com', href: 'https://www.facebook.com/' }, URL });
  vm.runInContext('window = globalThis;', context);
  vm.runInContext(FACEBOOK_AD_SKIP_JS, context);
  return { run: code => vm.runInContext(code, context), parse(value) {
    return JSON.parse(vm.runInContext(`JSON.stringify(JSON.parse(${JSON.stringify(JSON.stringify(value))}))`, context));
  } };
}

test('Facebook ad records are removed while organic records, cursors, videos and messages survive', () => {
  const p = page();
  const organic = { node: { id: 'friend', message: 'Sponsored research', video: { playable_url: 'content.mp4' } }, cursor: 'keep' };
  const value = { data: { viewer: { news_feed: { edges: [organic,
    { category: 'SPONSORED', node: { id: 'ad1' } },
    { node: { sponsored_data: { ad_id: 'ad2' } } },
    { node: { story: { sponsored_data: { __typename: 'SponsoredData' } } } },
    { node: { rendering_strategy: { view_model: { story: { sponsored_data: { ad_id: 'ad3' } } } } } },
    { node: { __typename: 'MarketplaceFeedAdStory' } },
  ], page_info: { end_cursor: 'end', has_next_page: true } },
  sideFeed: { nodes: [{ __typename: 'AdsSideFeedUnit' }, { id: 'contacts' }] },
  instream_video_ads: [{ id: 'ad' }], scrubber: { position: 42 }, video: { playable_url: 'video.mp4' },
  } }, extensions: { request_id: 'keep' } };
  const result = p.parse(value);
  assert.deepEqual(result.data.viewer.news_feed.edges, [organic]);
  assert.deepEqual(result.data.viewer.news_feed.page_info, value.data.viewer.news_feed.page_info);
  assert.deepEqual(result.data.viewer.sideFeed.nodes, [{ id: 'contacts' }]);
  assert.equal('instream_video_ads' in result.data.viewer, false);
  assert.deepEqual(result.data.viewer.scrubber, { position: 42 });
  assert.deepEqual(result.data.viewer.video, { playable_url: 'video.mp4' });
  assert.deepEqual(result.extensions, value.extensions);
});

test('bootstrap envelopes are cleaned; arbitrary JSON and disabled hooks preserve their data', () => {
  const p = page();
  const nodes = [{ sponsored_data: { ad_id: 'ad' } }, { id: 'organic' }];
  const value = { require: [['data', { __bbox: { result: { data: { nodes } } } }]] };
  assert.deepEqual(p.parse(value).require[0][1].__bbox.result.data.nodes, [{ id: 'organic' }]);
  assert.deepEqual(p.parse({ nodes }), { nodes }, 'Unrelated JSON objects are not feed envelopes');
  p.run('window.__boldFacebookAdSkip.setEnabled(false)');
  assert.deepEqual(p.parse(value), value);
  p.run(FACEBOOK_AD_SKIP_JS);
  assert.equal(p.parse(value).require[0][1].__bbox.result.data.nodes.length, 1, 'Re-enabling must not stack hooks');
});

test('Facebook protection accepts only supported HTTP(S) hosts and follows global/site switches', () => {
  const entry = { adblock: { enabled: true, isSiteEnabled: () => true } };
  for (const host of ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com']) {
    assert.equal(isFacebookUrl(`https://${host}/reels/`), true);
    assert.equal(protectionForFrame(`https://${host}/`, entry).enabled, true);
  }
  for (const url of ['https://facebook.com.unrelated.test/', 'https://unrelated.test/?host=facebook.com',
    'file://www.facebook.com/post', 'invalid']) {
    assert.equal(isFacebookUrl(url), false);
    assert.equal(protectionForFrame(url, entry), null);
  }
  entry.adblock.enabled = false;
  assert.equal(protectionForFrame('https://www.facebook.com/', entry).enabled, false);
  entry.adblock.enabled = true;
  entry.adblock.isSiteEnabled = () => false;
  assert.equal(protectionForFrame('https://www.facebook.com/', entry).enabled, false);
});

test('Facebook script IPC rejects unknown tabs, child frames and disabled website JavaScript', () => {
  let handler;
  const ipc = { on(channel, fn) { assert.equal(channel, 'facebook:getProtection'); handler = fn; } };
  registerFacebookProtection(ipc, () => null);
  const frame = { url: 'https://www.facebook.com/' };
  const event = { senderFrame: frame, sender: { mainFrame: frame, getLastWebPreferences: () => ({ javascript: true }) } };
  handler(event);
  assert.equal(event.returnValue, null);
  registerFacebookProtection(ipc, () => assert.fail('Untrusted context must not consult a profile'));
  const child = { ...event, senderFrame: { url: frame.url } };
  handler(child);
  assert.equal(child.returnValue, null);
  const disabled = { ...event, sender: { ...event.sender, getLastWebPreferences: () => ({ javascript: false }) } };
  handler(disabled);
  assert.equal(disabled.returnValue, null);
});
