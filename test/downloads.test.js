'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const { attachDownloadsToSession } = require('../src/main/downloads');

function download() {
  const item = new EventEmitter();
  item.getFilename = () => 'bold-lifecycle-fixture.txt';
  item.getTotalBytes = () => 100;
  item.getReceivedBytes = () => 10;
  item.paths = [];
  item.setSavePath = path => item.paths.push(path);
  item.cancelled = false;
  item.cancel = () => { item.cancelled = true; item.emit('done', {}, 'cancelled'); };
  return item;
}

test('download teardown detaches callbacks and cancels only private-window owned downloads', () => {
  const ses = new EventEmitter();
  const first = {}, second = {};
  const updates = [];
  const detachFirst = attachDownloadsToSession(ses, { ownsWebContents: wc => wc === first,
    getDownloadsDir: () => os.tmpdir(), onUpdate: record => updates.push(record.id) });
  const detachSecond = attachDownloadsToSession(ses, { ownsWebContents: wc => wc === second,
    getDownloadsDir: () => os.tmpdir() });
  const a = download(), b = download();
  ses.emit('will-download', {}, a, first);
  ses.emit('will-download', {}, b, second);
  assert.equal(a.paths.length, 1);
  assert.equal(b.paths.length, 1);
  detachFirst({ cancel: true });
  detachFirst({ cancel: true });
  assert.equal(a.cancelled, true);
  assert.equal(b.cancelled, false);
  assert.equal(ses.listenerCount('will-download'), 1);
  assert.equal(a.listenerCount('updated'), 0);
  assert.equal(a.listenerCount('done'), 0);
  a.emit('updated', {}, 'progressing');
  assert.equal(updates.length, 1);
  detachSecond();
  assert.equal(b.cancelled, false);
  assert.equal(ses.listenerCount('will-download'), 0);
});

test('completed downloads release listeners and are not cancelled during later teardown', () => {
  const ses = new EventEmitter();
  const detach = attachDownloadsToSession(ses, { getDownloadsDir: () => os.tmpdir() });
  const item = download();
  ses.emit('will-download', {}, item, {});
  item.emit('done', {}, 'completed');
  detach({ cancel: true });
  assert.equal(item.cancelled, false);
  assert.equal(item.listenerCount('updated'), 0);
});
