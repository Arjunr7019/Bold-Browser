'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { attachDownloadsToSession, sanitizeFilename } = require('../src/main/downloads');

test('filename sanitization handles dot names, trailing dots/spaces, and both path separators', () => {
  const cases = [
    [undefined, 'download'], ['', 'download'], ['.', 'download'], ['..', 'download'],
    ['...   ', 'download'], ['   ', 'download'], ['name.', 'name'], ['name. . ', 'name'],
    ['../../report.txt', 'report.txt'], ['..\\..\\report.txt', 'report.txt'],
    ['C:\\review\\Downloads\\..', 'download'], ['folder/..', 'download'],
    ['report<>:"|?*\x00.txt', 'report________.txt'],
    ['archive.tar.gz', 'archive.tar.gz'], ['report (1).txt', 'report (1).txt'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitizeFilename(input), expected, JSON.stringify(input));
  }
});

test('Windows device names are renamed, including extensions, case variants, and trailing dots', () => {
  const devices = ['CON', 'PRN', 'AUX', 'NUL',
    ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)];
  for (const device of devices) {
    for (const name of [device, `${device.toLowerCase()}.txt`, `${device}.tar.gz`, `${device} .txt`]) {
      assert.equal(sanitizeFilename(name), `_${name}`);
      assert.equal(sanitizeFilename(`${name}. `), `_${name}`);
    }
  }
  for (const name of ['CONsole.txt', 'NUL-file.txt', 'COM10.txt', 'LPT0']) {
    assert.equal(sanitizeFilename(name), name);
  }
});

// Exercise both platforms regardless of the OS running the test. The mocked
// filesystem records every collision probe, including the original '..' repro.
const downloadsSource = fs.readFileSync(require.resolve('../src/main/downloads'), 'utf8');
for (const [platform, paths, root] of [
  ['Windows', path.win32, 'C:\\review\\Downloads'],
  ['POSIX', path.posix, '/review/Downloads'],
]) {
  test(`${platform}: unsafe filenames and duplicate candidates stay directly inside the download root`, () => {
    for (const filename of ['.', '..', '.. ', 'CON', 'NUL.txt', 'LPT1', 'name.',
      '../Downloads-escaped/payload.txt', '..\\Downloads-escaped\\payload.txt', 'report.txt']) {
      for (const collisions of [0, 2]) {
        const probes = [];
        const sandbox = { module: { exports: {} }, require: name => {
          if (name === 'path') return paths;
          if (name === 'electron') return { app: { getPath: () => root } };
          if (name === 'fs') return {
            existsSync(target) {
              if (target === root) return true;
              assert.equal(paths.dirname(target), root, `escaped filesystem probe: ${target}`);
              probes.push(target);
              return probes.length <= collisions;
            },
            statSync: () => ({ isDirectory: () => true }),
          };
          throw new Error(`Unexpected module: ${name}`);
        } };
        vm.runInNewContext(downloadsSource, sandbox);
        const ses = new EventEmitter();
        const updates = [];
        const detach = sandbox.module.exports.attachDownloadsToSession(ses, {
          ownsWebContents: () => true, getDownloadsDir: () => root,
          onUpdate: record => updates.push(record),
        });
        try {
          const item = download();
          item.getFilename = () => filename;
          ses.emit('will-download', {}, item, {});
          assert.equal(item.cancelled, false);
          assert.equal(item.paths.length, 1);
          const safeName = sanitizeFilename(filename);
          const ext = paths.extname(safeName);
          const expected = collisions
            ? `${paths.basename(safeName, ext)} (${collisions})${ext}` : safeName;
          assert.equal(item.paths[0], paths.resolve(root, expected));
          assert.equal(paths.dirname(item.paths[0]), root);
          assert.equal(probes.length, collisions + 1);
          assert.equal(updates[0].path, item.paths[0]);
        } finally {
          detach();
        }
      }
    }
  });
}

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
