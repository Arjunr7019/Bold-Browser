'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PermissionPrompts } = require('../src/main/permissionPrompts');
const { attachPermissionsToSession } = require('../src/main/permissions');

function setup() {
  const contents = new EventEmitter();
  contents.isDestroyed = () => false;
  contents.mainFrame = { isDestroyed: () => false, detached: false };
  const messages = [];
  const win = new EventEmitter();
  win.isDestroyed = () => false;
  win.webContents = new EventEmitter();
  win.webContents.isDestroyed = () => false;
  win.webContents.send = (...args) => messages.push(args);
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

function assertReleased({ prompts, contents, win }) {
  assert.equal(prompts.pending.size, 0);
  for (const target of [contents, win, win.webContents]) assert.deepEqual(target.eventNames(), []);
}

for (const [targetName, event] of [
  ['contents', 'render-process-gone'], ['win', 'closed'],
  ['toolbar', 'destroyed'], ['toolbar', 'render-process-gone'],
  ['toolbar', 'did-start-navigation'],
]) {
  test(`${targetName} ${event} denies every pending request and releases lifecycle listeners`, async () => {
    const context = setup();
    const { contents, win, prompts, messages, request } = context;
    const pending = [request(), request()];
    const ids = messages.map(([, payload]) => payload.id);
    const target = targetName === 'toolbar' ? win.webContents : context[targetName];
    target.emit(event, { isMainFrame: true, isSameDocument: false });
    assert.deepEqual(await Promise.all(pending), [
      { decision: 'denied', remember: false }, { decision: 'denied', remember: false },
    ]);
    assertReleased(context);
    assert.deepEqual(messages.slice(2), ids.map(id => ['permission:cancelled', id]));
    for (const id of ids) assert.equal(prompts.respond(id, 'granted', true, win.webContents), false);
    contents.emit('destroyed'); // Repeated teardown is harmless.
    win.emit('closed');
    assert.equal(messages.length, 4);
  });
}

test('replaced or detached requesting documents cannot accept a delayed Allow', async () => {
  for (const invalidate of [
    ({ contents }) => { contents.mainFrame = { isDestroyed: () => false, detached: false }; },
    ({ contents }) => { contents.mainFrame.detached = true; },
    ({ contents }) => { contents.mainFrame.isDestroyed = () => true; },
    ({ prompts }) => { prompts.findWindow = () => null; },
  ]) {
    const context = setup();
    const pending = context.request();
    const id = context.messages[0][1].id;
    invalidate(context);
    assert.equal(context.prompts.respond(id, 'granted', true, context.win.webContents), false);
    assert.deepEqual(await pending, { decision: 'denied', remember: false });
    assertReleased(context);
  }
});

test('a failing cancellation notification cannot retain requests or interrupt window teardown', async () => {
  const context = setup();
  const pending = [context.request(), context.request()];
  context.win.webContents.send = () => { throw new Error('Toolbar disappeared'); };
  assert.doesNotThrow(() => context.prompts.cancelForWindow(context.win));
  assert.deepEqual(await Promise.all(pending), [
    { decision: 'denied', remember: false }, { decision: 'denied', remember: false },
  ]);
  assertReleased(context);
});

test('successful responses release all listeners and cannot be replayed', async () => {
  const context = setup();
  const pending = context.request();
  const id = context.messages[0][1].id;
  assert.equal(context.prompts.respond(id, 'granted', true, context.win.webContents), true);
  assert.deepEqual(await pending, { decision: 'granted', remember: true });
  assertReleased(context);
  assert.equal(context.prompts.respond(id, 'denied', false, context.win.webContents), false);
  assert.equal(context.messages.length, 1);
});

function permissionSession(context, remembered) {
  let requestHandler;
  const saved = [];
  attachPermissionsToSession({
    setPermissionRequestHandler: handler => { requestHandler = handler; },
    setPermissionCheckHandler: () => {},
  }, { get: () => remembered, remember: (...args) => saved.push(args) },
  (...args) => context.prompts.request(...args));
  return { requestHandler, saved };
}

test('navigation cancellation settles the native permission callback once without remembering a decision', async () => {
  const context = setup();
  const { requestHandler, saved } = permissionSession(context);
  const replies = [];
  const pending = requestHandler(context.contents, 'notifications', value => replies.push(value), {
    requestingUrl: 'https://example.test/', isMainFrame: true,
  });
  const id = context.messages[0][1].id;
  context.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  await pending;
  assert.deepEqual(replies, [false]);
  assert.deepEqual(saved, []);
  assert.equal(context.prompts.respond(id, 'granted', true, context.win.webContents), false);
  assertReleased(context);
});

test('unidentifiable subframes and missing or destroyed contents are denied without a prompt', async () => {
  for (const remembered of [undefined, 'granted']) {
    const context = setup();
    const { requestHandler, saved } = permissionSession(context, remembered);
    const replies = [];
    for (const contents of [null, { isDestroyed: () => true }, context.contents]) {
      await requestHandler(contents, 'notifications', value => replies.push(value), {
        requestingUrl: 'https://example.test/frame', isMainFrame: false,
      });
    }
    assert.deepEqual(replies, [false, false, false]);
    assert.deepEqual(saved, []);
    assert.deepEqual(context.messages, []);
    assertReleased(context);
  }
});
