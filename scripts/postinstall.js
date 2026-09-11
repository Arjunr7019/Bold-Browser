#!/usr/bin/env node
'use strict';

/**
 * postinstall.js — rebuilds adblock-rs against Electron's Node/V8 ABI if
 * (and only if) it actually installed successfully. adblock-rs is listed
 * under optionalDependencies specifically so a failed build on a
 * platform without a prebuilt binary (and without a Rust/cargo
 * toolchain) does NOT fail `npm install` for the rest of the app — see
 * FILTERS.md's "Unverified" section and README.md.
 *
 * This script is the second half of that safety net: a plain
 * `electron-rebuild -f -w adblock-rs` would itself throw/exit non-zero
 * if adblock-rs isn't in node_modules at all (optionalDependencies skip)
 * or if the rebuild fails for some other reason, and since this runs as
 * `postinstall`, that failure would propagate and fail `npm install`
 * all over again — exactly what optionalDependencies was meant to
 * avoid. So: check first, and never exit non-zero from here.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const adblockRsDir = path.join(__dirname, '..', 'node_modules', 'adblock-rs');

function log(message) {
  console.log(`[postinstall] ${message}`);
}

if (!fs.existsSync(adblockRsDir)) {
  log(
    'adblock-rs not present in node_modules (optional native dependency — ' +
      'likely no prebuilt binary for this platform, and no Rust/cargo ' +
      'toolchain to build one from source). Skipping @electron/rebuild ' +
      'for it. Ad blocking will use the built-in engines. See FILTERS.md ' +
      'if you want the Brave adblock-rust engine working.'
  );
  process.exit(0);
}

try {
  execSync('npx electron-rebuild -f -w adblock-rs', {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
  });
  log('adblock-rs rebuilt against Electron\'s ABI successfully.');
} catch (err) {
  log(
    'adblock-rs is present but @electron/rebuild failed for it — the ' +
      'native module likely won\'t load at runtime. Ad blocking will ' +
      'fall back to the built-in engines (this is caught gracefully at ' +
      'runtime — see src/main/adblock/braveEngine.js). See FILTERS.md.'
  );
}

// Always exit 0: this is an optional enhancement step, never a reason to
// fail `npm install` for the rest of the app.
process.exit(0);
