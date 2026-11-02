'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionPersistence } = require('../src/main/sessionPersistence');

const first = { activeIndex: 1, tabs: [
  { url: 'https://first.test/', pinned: true, muted: false },
  { url: 'bold://settings/', pinned: false, muted: true },
] };
const second = { activeIndex: 0, tabs: [{ url: 'https://second.test/', pinned: false, muted: false }] };

function persistence(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-session-'));
  const file = path.join(dir, 'session.json');
  const state = new SessionPersistence(file);
  t.after(() => {
    clearTimeout(state.timer);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('bold-session-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { state, file, read: () => new SessionPersistence(file).savedWindows() };
}

test('saving while browsing survives a new persistence instance and ignores unchanged updates', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, file, read } = persistence(t);
  state.updateWindow(1, first);
  const timer = state.timer;
  state.updateWindow(1, first);
  assert.equal(state.timer, timer);
  assert.equal(fs.existsSync(file), false);
  t.mock.timers.tick(250);
  assert.deepEqual(read(), [first]);
  assert.equal(state.timer, null);
});

test('closing one normal window removes it, while closing the last retains its full session', t => {
  const { state, read } = persistence(t);
  state.updateWindow(1, first);
  state.updateWindow(2, second);
  state.closeWindow(1);
  assert.deepEqual(read(), [second]);
  state.closeWindow(2);
  state.beginQuit();
  assert.deepEqual(read(), [second]);
  assert.equal(state.timer, null);
});

test('explicit quit saves every window before sequential close and late navigation events', t => {
  const { state, read } = persistence(t);
  state.updateWindow(1, first);
  state.updateWindow(2, second);
  state.beginQuit();
  state.closeWindow(1);
  state.updateWindow(2, { activeIndex: 0, tabs: [] });
  state.closeWindow(2);
  assert.deepEqual(read(), [first, second]);
});

test('opening a new normal window after the last was closed replaces the saved session', t => {
  const { state, read } = persistence(t);
  state.updateWindow(1, first);
  state.closeWindow(1);
  state.updateWindow(2, second);
  state.closeWindow(2);
  assert.deepEqual(read(), [second]);
});

test('an unwritable session file does not prevent window closure or quit', t => {
  const { state } = persistence(t);
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  t.mock.method(state.store, 'save', () => { throw new Error('Disk full'); });
  state.updateWindow(1, first);
  assert.doesNotThrow(() => state.closeWindow(1));
  assert.doesNotThrow(() => state.beginQuit());
  assert.equal(errors.length, 1);
});
