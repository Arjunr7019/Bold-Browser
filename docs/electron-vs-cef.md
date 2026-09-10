# Electron vs CEF — why two versions exist

The original spec recommended CEF specifically to avoid Electron for the
main browser engine, for good reasons (see below). This Electron version
exists as a faster-to-build alternative once network access made
`npm install` viable but a CEF binary download wasn't.

## Electron pros (why this version exists)
- No C++ toolchain, no CEF binary distribution to source/pin — `npm
  install` and you're building.
- `electron-builder` makes Windows installer + Linux AppImage/.deb
  packaging far less work than hand-rolling CEF packaging.
- Ad/tracker blocking at the network layer is straightforward via
  `session.webRequest.onBeforeRequest`.
- Faster iteration on toolbar/tab UI since it's just HTML/CSS/JS.

## Electron cons (why the original spec avoided it)
- `BrowserWindow`/`WebContentsView` are a higher-level abstraction than
  CEF's handler interfaces — less fine-grained control over Chromium
  internals.
- Cosmetic (element-hiding) filtering has to go through content-script
  injection rather than a native hook.
- Heavier baseline resource footprint per window than a lean CEF shell.
- Electron bundles its own Chromium on its own release cadence — less
  direct control over the exact Chromium version than pinning a CEF
  release yourself.
- No direct access to CEF's finer multi-process handler set (separate
  `CefRequestHandler`, `CefDownloadHandler`, etc. per browser instance).

## Bottom line

Electron is a reasonable foundation for a real v1 product — several
real browsers (early Min, Wexond) shipped this way. For a long-term
Brave-comparable product with deep Shields-style engine integration, CEF
(or a Chromium fork) remains the better foundation, per the original
spec's Option A/B framing.
