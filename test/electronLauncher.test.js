'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../scripts/run-electron.js'), 'utf8');

function launch(args = ['.'], env = { ELECTRON_RUN_AS_NODE: '1', PATH: 'tooling-path' }) {
  const child = new EventEmitter();
  const signals = [];
  child.kill = signal => signals.push(signal);
  const parent = new EventEmitter();
  parent.argv = ['node', 'run-electron.js', ...args];
  parent.env = env;
  const errors = [];
  let spawned;
  vm.runInNewContext(source, {
    process: parent,
    console: { error: message => errors.push(message) },
    require(name) {
      if (name === 'electron') return 'electron-binary';
      assert.equal(name, 'node:child_process');
      return { spawn(binary, argv, options) { spawned = { binary, argv, options }; return child; } };
    },
  });
  return { child, parent, spawned, errors, signals };
}

test('launches Electron outside inherited Node mode without changing the parent environment or arguments', () => {
  const args = ['.', '--dev', '--user-data-dir=C:\\profile with spaces'];
  const { parent, spawned } = launch(args);
  assert.equal(spawned.binary, 'electron-binary');
  assert.deepEqual(spawned.argv, args);
  assert.equal(Object.hasOwn(spawned.options.env, 'ELECTRON_RUN_AS_NODE'), false);
  assert.equal(spawned.options.env.PATH, 'tooling-path');
  assert.equal(parent.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(spawned.options.stdio, 'inherit');
  assert.equal(spawned.options.windowsHide, false, 'The interactive browser window must be allowed to show');
});

test('works without inherited Node mode and reports child exit failures to npm', () => {
  const { child, parent, spawned } = launch(['scripts/creation-ipc-smoke.js'], { PATH: 'tooling-path' });
  assert.equal(spawned.options.env.PATH, 'tooling-path');
  child.emit('close', 7, null);
  assert.equal(parent.exitCode, 7);
});

test('reports a spawn error and a signal exit as failures', () => {
  const { child, parent, errors } = launch();
  child.emit('error', new Error('spawn EPERM'));
  assert.equal(parent.exitCode, 1);
  assert.match(errors[0], /spawn EPERM/);
  child.emit('close', null, 'SIGTERM');
  assert.equal(parent.exitCode, 1);
});

test('forwards termination to the running browser and leaves an exited child alone', () => {
  const { child, parent, signals } = launch();
  parent.emit('SIGINT');
  assert.deepEqual(signals, ['SIGINT']);
  child.emit('close', 0, null);
  parent.emit('SIGTERM');
  assert.deepEqual(signals, ['SIGINT']);
  assert.equal(parent.exitCode, 0);
});
