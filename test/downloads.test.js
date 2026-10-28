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
  assert.equal(ses.listenerCount('will-download'), 1);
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
  const detach = attachDownloadsToSession(ses, { ownsWebContents: () => true, getDownloadsDir: () => os.tmpdir() });
  const item = download();
  ses.emit('will-download', {}, item, {});
  item.emit('done', {}, 'completed');
  detach({ cancel: true });
  assert.equal(item.cancelled, false);
  assert.equal(item.listenerCount('updated'), 0);
  assert.equal(item.listenerCount('done'), 0);
});

test('one shared session listener routes each download and its updates to its owning subscriber', () => {
  const ses = new EventEmitter();
  const first = {}, second = {};
  const updates = [[], []];
  const disposers = [first, second].map((owner, index) => attachDownloadsToSession(ses, {
    ownsWebContents: contents => contents === owner,
    getDownloadsDir: () => os.tmpdir(),
    onUpdate: record => updates[index].push({ ...record }),
  }));
  assert.equal(ses.listenerCount('will-download'), 1);
  const a = download(), b = download(), unrelated = download();
  ses.emit('will-download', {}, a, first);
  ses.emit('will-download', {}, b, second);
  ses.emit('will-download', {}, unrelated, {});
  assert.equal(a.paths.length, 1);
  assert.equal(b.paths.length, 1);
  assert.equal(unrelated.paths.length, 0);
  assert.equal(updates[0].length, 1);
  assert.equal(updates[1].length, 1);
  assert.notEqual(updates[0][0].id, updates[1][0].id);
  a.emit('updated', {}, 'interrupted');
  assert.equal(updates[0].at(-1).receivedBytes, 10);
  assert.equal(updates[0].at(-1).state, 'interrupted');
  assert.equal(updates[1].length, 1);
  disposers[0]();
  assert.equal(a.cancelled, false, 'Normal downloads continue without retaining their window');
  a.emit('updated', {}, 'progressing');
  a.emit('done', {}, 'completed');
  assert.equal(updates[0].length, 2);
  assert.equal(a.listenerCount('updated'), 0);
  assert.equal(a.listenerCount('done'), 0);
  b.emit('done', {}, 'completed');
  assert.equal(updates[1].at(-1).state, 'completed');
  assert.equal(ses.listenerCount('will-download'), 1);
  disposers[1]();
  assert.equal(ses.listenerCount('will-download'), 0);
});

test('overlapping ownership cannot configure or record an item twice, and the last unsubscribe permits reattachment', () => {
  const ses = new EventEmitter();
  const updates = [[], []];
  const subscribe = index => attachDownloadsToSession(ses, {
    ownsWebContents: () => true, getDownloadsDir: () => os.tmpdir(),
    onUpdate: record => updates[index].push(record.id),
  });
  const first = subscribe(0), second = subscribe(1);
  const item = download();
  ses.emit('will-download', {}, item, {});
  assert.equal(item.paths.length, 1);
  assert.equal(updates[0].length + updates[1].length, 1);
  first();
  const next = download();
  ses.emit('will-download', {}, next, {});
  assert.equal(next.paths.length, 1);
  assert.equal(updates[1].length, 1);
  second();
  assert.equal(ses.listenerCount('will-download'), 0);
  const reattached = subscribe(0);
  assert.equal(ses.listenerCount('will-download'), 1);
  const last = download();
  ses.emit('will-download', {}, last, {});
  assert.equal(last.paths.length, 1);
  reattached();
  assert.equal(ses.listenerCount('will-download'), 0);
});

test('subscribers without ownership do not claim downloads', () => {
  const ses = new EventEmitter();
  const detach = attachDownloadsToSession(ses);
  const item = download();
  ses.emit('will-download', {}, item, {});
  assert.equal(item.paths.length, 0);
  detach();
});
