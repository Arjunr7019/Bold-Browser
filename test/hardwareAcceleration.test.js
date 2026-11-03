'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function load(filename, dependencies, globals = {}) {
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, __dirname: path.dirname(filename), console,
    require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : localRequire(name),
    ...globals,
  }, { filename });
  return module.exports;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bold-gpu-startup-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('bold-gpu-startup-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profileDir = path.join(root, 'profiles', 'default');
  fs.mkdirSync(profileDir, { recursive: true });
  const profile = load(path.resolve(__dirname, '../src/main/profile.js'), {
    electron: { session: { fromPartition() { assert.fail('Startup must not create a session'); } } },
  });
  return { root, profileDir, profile, settingsFile: path.join(profileDir, 'settings.json') };
}

function startup(root, profile, platform) {
  const calls = [];
  const app = {
    on() {},
    getPath(name) { assert.equal(name, 'userData'); return root; },
    disableHardwareAcceleration() { calls.push('disable'); },
    whenReady() { calls.push('whenReady'); return new Promise(() => {}); },
  };
  const filename = path.resolve(__dirname, '../src/main/main.js');
  const dependencies = { electron: { app }, './profile': profile };
  // Unused browser services stay unloaded; the real settings/store code runs above.
  for (const [, name] of fs.readFileSync(filename, 'utf8').matchAll(/require\('(.\/.+?)'\)/g)) {
    if (name !== './profile') dependencies[name] = {};
  }
  dependencies['./permissionPrompts'] = { PermissionPrompts: class {} };
  dependencies['./internalPages'] = { registerBoldScheme() {} };
  const main = load(filename, dependencies, { process: { platform } });
  load(path.resolve(__dirname, '../src/main/bootstrap.js'), { './main': main });
  return calls;
}

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`${platform}: saved GPU preference applies before readiness and changes on restart`, t => {
    const { root, profileDir, profile } = fixture(t);
    const settings = profile.loadProfileSettings(profileDir);
    settings.set('hardwareAcceleration', false);
    assert.deepEqual(startup(root, profile, platform), ['disable', 'whenReady']);
    settings.set('hardwareAcceleration', true);
    assert.deepEqual(startup(root, profile, platform), ['whenReady']);
  });
}

for (const [name, raw] of [
  ['missing file', undefined], ['missing setting', '{"theme":"dark"}'],
  ['invalid JSON', '{broken'], ['invalid type', '{"hardwareAcceleration":"false"}'],
]) {
  test(`${name}: startup keeps the default GPU policy`, t => {
    const { root, profile, settingsFile } = fixture(t);
    if (raw !== undefined) fs.writeFileSync(settingsFile, raw);
    assert.deepEqual(startup(root, profile, process.platform), ['whenReady']);
    if (raw !== undefined) assert.equal(fs.readFileSync(settingsFile, 'utf8'), raw);
  });
}
