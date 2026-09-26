# Bold Browser (Electron edition)

A Chromium-based desktop browser for Windows and Linux with built-in
ad/tracker blocking, built on **Electron** instead of raw CEF — see
[`docs/electron-vs-cef.md`](docs/electron-vs-cef.md) for why you'd pick
one over the other, and the sibling `bold-browser` (CEF/C++) project for
the alternative architecture.

Not affiliated with, derived from, or branded as Brave. No Brave code,
logos, or trademarks are used.

## What's implemented

**Milestone 1:**
- Tabs (new/close/switch/duplicate/reopen-closed), via `WebContentsView`
- Address bar with URL/search detection, back/forward/reload/stop
- Keyboard shortcuts: Ctrl+T, Ctrl+W, Ctrl+Shift+T, Ctrl+L, Ctrl+R,
  Ctrl+, (Settings), Ctrl+Tab, Ctrl+Shift+Tab
- Normal (persistent) profile + Incognito windows with isolated,
  non-persistent sessions
- **AdBlockEngine**: an isolated, pure, unit-tested module (`src/main/adblock/engine.js`)
  that parses a subset of established adblock filter syntax
  (`||domain^`, `@@` exceptions, resource-type and third-party options)
  and makes block/allow decisions — wired into Electron's
  `session.webRequest` via `sessionBridge.js`, the only file that couples
  the engine to Electron
- `FilterListManager`: download → validate → atomic-swap filter list
  updates, with a last-known-good cache and a small bundled offline
  starter list
- Per-site Shields-style toggle + block-count stats, in a toolbar panel
- Downloads with sanitized save paths (no trusting a page-suggested path)
- History and bookmarks, persisted as JSON per profile

**Milestone 2 (this round):**
- **Cosmetic filtering** (Phase 8): `src/main/adblock/cosmeticEngine.js` —
  a second engine, deliberately isolated from the network `AdBlockEngine`
  (different rule syntax `##selector` / `domain##selector` / `#@#`
  exceptions, different data, different application point). Hides
  leftover empty ad containers via CSS injection (`webContents.insertCSS`)
  only — never script. Respects the same per-site Shields toggle as
  network blocking.
- **Permissions** (Phase 14): `src/main/permissions.js` wires
  `session.setPermissionRequestHandler`/`setPermissionCheckHandler` to a
  custom in-app prompt (toolbar panel, Allow/Block/Remember) instead of
  an OS dialog. Decisions are stored per-origin in a new
  `PermissionStore` (only when "Remember" is checked). Fullscreen is
  auto-allowed (not privacy-sensitive the way camera/mic/location/notifications
  are); every other permission prompts.
- **Settings UI** (Phase 17) at `bold://settings`, served through a new
  privileged `bold://` internal-pages scheme (Phase 18) with sections for
  General, Appearance, Search, Privacy, Security, Ad blocking, Downloads,
  Permissions, Profiles, and Advanced — including a working "Clear
  browsing data" flow and a permissions table with per-entry removal.
  `bold://about` also exists (version/Electron/Chromium/Node info).
  Navigation to `bold://` is guarded so only an explicit,
  main-process-controlled navigation (address bar, the Settings button,
  a tab's own creation URL) can load one — a page can't link/JS-navigate
  itself there (see `tabManager.js`'s `will-navigate` handler).
- Configurable search engine, homepage, startup behavior, and download
  location — all read live from Settings.
- **YouTube in-player video-ad skipping** (experimental,
  `src/main/sitescripts/youtubeAdSkip.js`): watches the YouTube player's
  own "ad showing" state and clicks its skip button or seeks the ad to
  its end, since neither engine above can reach in-player ads by domain
  or CSS alone (see `FILTERS.md`). This is the one place in the codebase
  that injects JavaScript into a page rather than just CSS or network
  rules — scoped strictly to youtube.com, using a fixed bundled script,
  gated behind its own Settings toggle. Toggle it under Settings → Ad
  blocking → "Skip in-player YouTube video ads."
- **Brave `adblock-rust` engine** (optional, `src/main/adblock/braveEngine.js`):
  wraps the real engine that powers ad blocking in the Brave browser
  (npm `adblock-rs`, MPL-2.0) — full ABP/uBO filter syntax, preferred
  over the hand-rolled engines for both network blocking and cosmetic
  hiding when available, with automatic fallback to them if not.
  `FilterListManager` now points at real EasyList/EasyPrivacy by
  default. **This is a native module and could not be installed or
  tested in this project's offline development environment** — see the
  "⚠️ Unverified" section in `FILTERS.md` before assuming it works,
  and run `npm install` with network access + check the `postinstall`
  (`@electron/rebuild`) step succeeded.
- **Extensions** (`bold://extensions`, `src/main/extensions.js`): loads
  real Chrome extensions using Electron's actual extension API — but
  **unpacked only, no Chrome Web Store** (that's a deliberate Electron/
  Google limitation, not a gap here — see `EXTENSIONS.md` for why and
  for the legitimate ways to get an extension's unpacked files). Full
  management page (load/enable/disable/remove/errors), persisted across
  restarts, toolbar icon strip with popup support, puzzle-piece menu
  button. Not available in Incognito (Electron itself refuses this, not
  a choice made here). Same "unverified in this offline environment"
  caveat as the Brave engine — see `EXTENSIONS.md`'s "⚠️ Unverified"
  section.

## What's NOT implemented yet

- HTTPS-upgrade *enforcement* (setting exists in Settings, not yet
  enforced — currently informational only)
- Third-party cookie blocking *enforcement* (setting exists, not wired
  into session cookie policy yet)
- Per-tab JavaScript enable/disable (setting is global + takes effect on
  next new tab, not the current one)
- "Ask where to save downloads" (setting stored, not wired into the
  download flow yet)
- `bold://history`, `bold://bookmarks`, `bold://downloads`,
  `bold://newtab` pages (data/IPC already exists via the toolbar panels;
  dedicated internal pages for these aren't built yet)
- Code signing / auto-update
- A fully guaranteed YouTube ad-skip: it's best-effort DOM polling, and
  YouTube changing its markup can silently break the selectors in
  `youtubeAdSkip.js` until they're updated — see `FILTERS.md`.
- uBlock Origin scriptlet/redirect resources for the Brave engine (so
  `injected_script` stays empty out of the box) and its
  `hidden_class_id_selectors`-based incremental generic hiding — see
  FILTERS.md's Brave-engine section for exactly what's missing and why.
- **The Brave engine integration itself is unverified** — native module,
  no network access in this environment to install/build/run it. It's
  wired correctly against the published API as far as static review can
  confirm, but "does `npm install` actually succeed and does ad blocking
  visibly improve" has not been observed. See `FILTERS.md`.
- Chrome Web Store browsing/install (deliberately not attempted — see
  `EXTENSIONS.md`), `.crx` extraction, badge text, context menu items,
  `chrome.action.onClicked` for extensions without a declared popup,
  options-page UI, and update checking for extensions.

## Fixed since the last round

- **Toolbar/tab strip still showing during video fullscreen**: our tab
  content is a `WebContentsView` manually positioned below the toolbar
  (`tabManager.js`'s `_layoutActiveView`) rather than the window's own
  top-level content, so — unlike a plain single-webContents Electron
  app — nothing made the chrome hide automatically when a page (e.g.
  YouTube's player) requested HTML5 fullscreen; that wiring never
  existed. Added `enter-html-full-screen`/`leave-html-full-screen`
  handling per tab: the active tab's view now expands to cover the
  entire window (hiding the toolbar/tab strip beneath it) and the
  window itself goes OS-fullscreen, both cleanly reverted on exit —
  including switching tabs or closing the fullscreen tab mid-fullscreen,
  which now exits it properly instead of leaving the window stuck.
- **Extensions support (new)**: `bold://extensions` plus toolbar
  integration — this is a new feature, not a fix, but noted here for
  the running history. See the "What's implemented" entry above and
  `EXTENSIONS.md` for the full picture, especially the "no Chrome Web
  Store" boundary and the unverified/no-live-testing caveat.
- **Taskbar/app icon invisible**: the icon was the transparent-background
  navy tiger mark with no fill — on a dark taskbar this is dark-on-dark
  and nearly disappears. Rebuilt `resources/icons/icon.ico`/`icon.png`
  with a solid navy rounded-square background and the light tiger mark
  on top, matching how every other icon in a taskbar actually looks
  (filled, not just a bare transparent glyph).
- **New-tab button location**: moved from the toolbar row into the tab
  strip itself, to the right of the tabs (`index.html`'s `.tabstrip-btn`)
  — matches standard browser convention instead of living in the
  address-bar row.
- **New tabs opened example.com instead of Google**: the "+" button,
  Ctrl+T, and the `tabs:new` IPC default all used a hardcoded
  `https://example.com`. Introduced `DEFAULT_NEW_TAB_URL` in
  `tabManager.js` (now `https://www.google.com/`) and pointed all three
  at it. Left the separate, already-configurable `homepage` Settings
  value alone — that still controls the first tab at app startup, not
  new-tab clicks.
- **Dark-mode logo**: the toolbar mark and the About page wordmark now
  swap to the light-gray transparent variants automatically when the
  theme is dark (`renderer.js`/`about.js`'s `applyTheme`), instead of
  showing the dark-navy versions against a dark background.
- **No way to actually inspect a page**: there was no DevTools access
  anywhere in the app — a real gap on its own, and specifically the
  thing needed to diagnose "YouTube ads still playing" reports rather
  than guessing. Added **F12** / **Ctrl+Shift+I** (and
  `tabManager.js`'s `toggleDevTools`, reachable via IPC too) to open
  DevTools, detached, for the active tab.
- **YouTube ad detection was a black box**: `youtubeAdSkip.js` now logs
  observable `[BoldAdSkip]`-prefixed state transitions to the console
  (script injected, ad detected, action taken, ad cleared) instead of
  running silently, and checks several redundant signals for "an ad is
  showing" instead of two specific class names — more resilient to any
  one of them going stale when YouTube updates its markup, and, more
  importantly, now diagnosable when it does. See `FILTERS.md`'s new
  "Diagnosing ads are still playing" section for exactly how to read the
  console output and what each case means.
- **`npm install` failing entirely because `adblock-rs` couldn't
  compile**: confirmed in practice — no prebuilt binary matched, and the
  fallback source build needs `cargo` (Rust), which isn't installed by
  default. `adblock-rs` was in `dependencies`, so its build failure took
  the whole install down. Fixed by moving it to `optionalDependencies`
  (a failed optional dependency doesn't fail `npm install`) and
  replacing the `postinstall` command with `scripts/postinstall.js`,
  which checks whether `adblock-rs` actually installed before attempting
  the Electron-ABI rebuild step and never exits non-zero either way. See
  `FILTERS.md` for the full story and how to get the Brave engine
  actually running if you want it (install Rust via rustup.rs).
- **`bold://settings` rendering blank**: `protocol.handle()` only
  registers on `session.defaultSession`, but tabs run in the profile's
  own partitioned session (`persist:default`, or a fresh partition per
  Incognito window) — so the handler never fired there, and the
  resulting `ERR_ABORTED` was silently swallowed. Fixed by registering
  the handler per-session (`internalPages.js`'s
  `registerBoldProtocolHandlerForSession`), called once for
  `defaultSession` and once for every profile's session as it's created.
- **Dark/light theme not applying**: the setting was stored but nothing
  ever read it. Both stylesheets (`renderer/styles.css`,
  `renderer/internal/internal.css`) are now CSS-variable-based with a
  `[data-theme="dark"]` override; the toolbar and every `bold://` page
  fetch the setting on load and apply it, and changing it in Settings
  broadcasts live to every window on that profile (`settings:update`
  IPC) so an already-open toolbar updates immediately, not just on
  reload.
- **App icons**: real icons generated from the provided logo
  (`resources/icons/icon.ico` multi-resolution for Windows,
  `icon.png` for Linux/`BrowserWindow`), a small mark in the toolbar's
  tab strip, and the wordmark on `bold://about`.
- **YouTube in-player video ads**: added the ad-skip script described
  above. The earlier round only blocked YouTube's separate ad-request
  endpoints (still in place), which can't touch ads served through the
  player itself — this closes that specific gap, within the limits
  noted above.
- **Some YouTube video ads still getting through**: added the Brave
  `adblock-rust` engine as a preferred, more capable layer (real
  EasyList/EasyPrivacy instead of the tiny built-in starter list, full
  filter syntax, scriptlet-injection support if you wire up resources)
  — on top of, not instead of, the YouTube ad-skip script from the
  previous round. See `FILTERS.md` for what this closes and what it
  still doesn't (server-side ad-insertion changes YouTube makes are an
  ongoing arms race for every ad blocker, not just this one).

## Running it

```bash
npm install
npm start
```

`adblock-rs` is listed under `optionalDependencies`, specifically
because its install step compiles a native addon and there's no
guarantee a prebuilt binary exists for your platform. **If you don't
have a Rust toolchain (`cargo`) installed, `npm install` will print a
build failure for `adblock-rs` and skip it — that's expected, and `npm
install` still succeeds overall.** (Earlier revisions of this project
had this as a regular dependency, which caused exactly this failure to
take down the entire install — fixed now.) `scripts/postinstall.js`
double-checks this too: it only attempts the Electron-ABI rebuild step
if `adblock-rs` actually installed, and never exits non-zero either way.

Either way, `npm start` will work — ad blocking uses the built-in
engines (`engine.js`/`cosmeticEngine.js`) when the Brave engine isn't
available, and the Brave engine when it is. To actually get the Brave
engine running:

- **Easiest**: check if a prebuilt binary matched for your platform —
  if `node_modules/adblock-rs` exists after `npm install` with no build
  error, it likely worked, though the rebuild-for-Electron step still
  needs to succeed too (watch the `[postinstall]` log line).
- **If not**: install Rust via [rustup](https://rustup.rs/), then
  re-run `npm install` so `adblock-rs` can compile from source.

Open Settings with the gear icon in the toolbar, or Ctrl+, . Theme is
under Settings → Appearance.

## Testing

```bash
npm test
```

Runs all engines' regression suites headless (50 tests total: 18 for the
network `AdBlockEngine`, 14 for the `CosmeticFilterEngine`, 3 for the
YouTube ad-skip hostname matching, 8 for the Brave-engine wrapper's pure
helpers and its fallback behavior when the native module isn't loaded,
7 for the extensions manifest-parsing helpers (`popupUrlFor`/`iconUrlFor`) —
no Electron/Chromium required to run any of them, same "testable without
launching Chromium" property as the CEF sibling project's `IFilterEngine`).
The Brave-engine tests exercise the real "not available" path in this
environment, since `adblock-rs` was never actually installed here.

## Packaging

```bash
npm run dist:win     # Windows NSIS installer
npm run dist:linux   # Linux AppImage + .deb
```

See `electron-builder`'s config in `package.json` under `"build"`. Real
icons are already in place under `resources/icons/`. The build config
now unpacks `adblock-rs` from the asar archive (`asarUnpack`) since
native `.node` binaries can't execute from inside one — also unverified
end-to-end in this environment; double-check a packaged build actually
launches before shipping it.

## Architecture

See [`docs/architecture.md`](docs/architecture.md).

## License

See `LICENSE`. Electron/Chromium and any bundled filter lists retain
their own licenses — see `THIRD_PARTY_NOTICES.txt`.
