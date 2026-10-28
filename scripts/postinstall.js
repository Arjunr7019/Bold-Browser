'use strict';

// Neon napi-1 is ABI stable. The addon builds itself using cargo during
// install; electron-rebuild cannot supply the missing Rust toolchain.
try {
  const { FilterSet, Engine } = require('adblock-rs');
  const filters = new FilterSet(false);
  filters.addFilters('||ads.example.test^');
  if (new Engine(filters).check('https://ads.example.test/a.js', 'https://example.org', 'script') !== true) {
    throw new Error('native blocking self-test failed');
  }
  console.log('[adblock] Rust engine loaded and passed its blocking self-test.');
} catch (error) {
  console.warn('[adblock] Rust engine unavailable: ' + error.message);
  console.warn('[adblock] Build the native engine with npm run build:adblock. See FILTERS.md for prerequisites.');
  console.warn('[adblock] Using the full-syntax Ghostery fallback.');
  if (process.argv.includes('--require-native')) process.exitCode = 1;
}
