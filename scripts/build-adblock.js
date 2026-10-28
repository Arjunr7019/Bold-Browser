'use strict';

const { spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

// The GNU toolchain includes a linker for this Rust-only Node-API addon.
// Keep the override local to the build; other projects may still use MSVC.
const env = { ...process.env };
env.RUSTUP_TOOLCHAIN ||= process.platform === 'win32' && process.arch === 'x64'
  ? '1.98-x86_64-pc-windows-gnu'
  : '1.98';
const cargoBin = path.join(env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'bin');
env.PATH = cargoBin + path.delimiter + (env.PATH || '');

try {
  const addonDir = path.dirname(require.resolve('adblock-rs/package.json'));
  const copyArtifact = require.resolve('cargo-cp-artifact/bin/cargo-cp-artifact.js');
  console.log('[adblock] Building native engine with ' + env.RUSTUP_TOOLCHAIN);
  console.log('[adblock] If this toolchain is missing, run: rustup toolchain install '
    + env.RUSTUP_TOOLCHAIN + ' --profile minimal');
  const build = spawnSync(process.execPath, [copyArtifact, '-ac', 'adblock-rs', 'index.node', '--',
    'cargo', 'build', '--locked', '--release', '--message-format=json-render-diagnostics'], {
    cwd: path.join(addonDir, 'js'), env, stdio: 'inherit', windowsHide: true,
  });
  if (build.error) throw build.error;
  if (build.status !== 0) {
    process.exitCode = build.status || 1;
  } else {
    // A successful compiler exit alone does not prove the addon can load.
    const check = spawnSync(process.execPath,
      [path.join(__dirname, 'postinstall.js'), '--require-native'],
      { env, stdio: 'inherit', windowsHide: true });
    if (check.error) throw check.error;
    process.exitCode = check.status || (check.signal ? 1 : 0);
  }
} catch (error) {
  console.error('[adblock] Native build failed: ' + error.message);
  console.error('[adblock] Install the optional package with npm install --include=optional. See FILTERS.md.');
  process.exitCode = 1;
}
