'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PermissionPrompts } = require('../src/main/permissionPrompts');

function setup() {
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  const messages = [];
  const win = { isDestroyed: () => false, webContents: {
    isDestroyed: () => false, send: (...args) => messages.push(args),
  } };
  const prompts = new PermissionPrompts(() => win);
  const request = () => prompts.request('https://example.test', 'notifications', 'show notifications', contents);
  return { contents, win, prompts, messages, request };
}

test('destroyed requesting contents deny and release pending permission state/listeners', async () => {
  const { contents, prompts, messages, request } = setup();
  const pending = request();
  const id = messages[0][1].id;
  contents.isDestroyed = () => true;
  contents.emit('destroyed');
  assert.deepEqual(await pending, { decision: 'denied', remember: false });
  assert.equal(prompts.pending.size, 0);
  assert.equal(contents.listenerCount('did-start-navigation'), 0);
  assert.equal(contents.listenerCount('destroyed'), 0);
  assert.deepEqual(messages[1], ['permission:cancelled', id]);
});

test('window teardown cancels its own prompts without cancelling another window', async () => {
  const first = setup();
  const second = setup();
  const prompts = new PermissionPrompts(contents => contents === first.contents ? first.win : second.win);
  const a = prompts.request('https://a.test', 'notifications', '', first.contents);
  const b = prompts.request('https://b.test', 'notifications', '', second.contents);
  prompts.cancelForWindow(first.win);
  prompts.cancelForWindow(first.win);
  assert.deepEqual(await a, { decision: 'denied', remember: false });
  assert.equal(prompts.pending.size, 1);
  const id = second.messages[0][1].id;
  assert.equal(prompts.respond(id, 'granted', true, second.win.webContents), true);
  assert.deepEqual(await b, { decision: 'granted', remember: true });
  assert.equal(prompts.pending.size, 0);
});

test('full main-frame navigation cancels prompts; subframe and same-document navigation do not', async () => {
  const { contents, prompts, request } = setup();
  const pending = request();
  contents.emit('did-start-navigation', { isSameDocument: false, isMainFrame: false });
  contents.emit('did-start-navigation', { isSameDocument: true, isMainFrame: true });
  assert.equal(prompts.pending.size, 1);
  contents.emit('did-start-navigation', { isSameDocument: false, isMainFrame: true });
  assert.deepEqual(await pending, { decision: 'denied', remember: false });
  assert.equal(prompts.pending.size, 0);
});

test('only the requesting window can respond, and cancelled IDs cannot grant permission', async () => {
  const { win, prompts, messages, request } = setup();
  const pending = request();
  const id = messages[0][1].id;
  assert.equal(prompts.respond(id, 'granted', true, {}), false);
  assert.equal(prompts.respond(id, 'invalid', true, win.webContents), false);
  prompts.cancelForWindow(win);
  assert.equal(prompts.respond(id, 'granted', true, win.webContents), false);
  assert.deepEqual(await pending, { decision: 'denied', remember: false });
});
