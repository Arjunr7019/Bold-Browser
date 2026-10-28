# Bold Browser (Electron) — Architecture

## Process model

Electron already gives a Chromium multi-process split (main / renderer /
GPU / utility). Bold Browser's own code sits in two places:

```
Main process (Node.js, privileged — src/main/)
 ├─ main.js            — app lifecycle, window creation, IPC handlers
 ├─ tabManager.js       — tab state + WebContentsView lifecycle (per window)
 ├─ profile.js          — normal vs incognito session partitions
 ├─ store.js            — JSON-backed settings/history/bookmarks/permissions/extensions
 ├─ downloads.js         — safe download handling
 ├─ permissions.js       — permission prompt routing + remembered decisions
 ├─ internalPages.js     — bold:// privileged scheme (settings, about, extensions)
 ├─ extensions.js        — ExtensionManager: wraps Electron's real unpacked-
 │                          extension API (load/enable/disable/remove,
 │                          persisted across restarts) — see EXTENSIONS.md
 ├─ adblock/
 │   ├─ engine.js          — pure AdBlockEngine (network), no Electron dependency
 │   ├─ cosmeticEngine.js  — pure CosmeticFilterEngine (element hiding), isolated from engine.js
 │   ├─ braveEngine.js     — optional wrapper around Brave's adblock-rust
 │   │                       native engine (npm `adblock-rs`); preferred
 │   │                       over engine.js/cosmeticEngine.js when
 │   │                       available, with a real fallback when it
 │   │                       isn't — see FILTERS.md
 │   ├─ filterListManager.js — fetch/validate/atomic-swap filter lists
 │   └─ sessionBridge.js   — the ONLY file coupling engine.js/braveEngine.js to Electron's webRequest
 └─ sitescripts/
     └─ youtubeAdSkip.js   — YouTube-only in-player ad-skip script; the one
                             place in the codebase that injects JS (not
                             just CSS) into a page — see "YouTube ad-skip"
                             below and FILTERS.md for why it's separate
                             from adblock/ entirely.

Chrome window (renderer, sandboxed, contextIsolation — src/renderer/)
 └─ toolbar UI: tab strip, address bar, nav buttons, Shields panel,
    permission-prompt panel — talks to main process only via the narrow
    `window.boldBrowser` bridge defined in src/preload/chrome-preload.js

Tab content (renderer, sandboxed, contextIsolation — WebContentsView per tab)
 └─ visited web pages. src/preload/tab-preload.js exposes NOTHING to
    page JavaScript — this is the enforcement point for "never expose
    unrestricted native APIs to arbitrary website JavaScript".

Internal pages (renderer, sandboxed, contextIsolation — src/renderer/internal/)
 └─ bold://settings, bold://about. Loaded in a WebContentsView like any
    tab, but with src/preload/internal-preload.js — a narrow bridge that
    only activates when `location.protocol === 'bold:'` (see
    "bold:// scheme" below).
```

## Why the AdBlockEngine and CosmeticFilterEngine are isolated

`src/main/adblock/engine.js` (network) and `src/main/adblock/cosmeticEngine.js`
(element hiding) both avoid importing `electron`. Each takes a plain
input object and returns a plain result — `engine.match(requestContext)`
and `cosmeticEngine.selectorsForHost(host)`/`cssForHost(host)`. This
mirrors the CEF/C++ sibling project's `IFilterEngine` contract on
purpose, so:

- Both are unit-testable with plain `node --test`, no app launch needed
  (50 tests total, see `test/`).
- The blocking/hiding logic could be relocated (e.g. into a native
  module, or ported to the CEF version) without touching Electron-specific
  code.
- `sessionBridge.js` (network → `session.webRequest`) and `tabManager.js`'s
  `_applyCosmeticFilters` (cosmetic → `webContents.insertCSS`) are thin,
  reviewable adapters — the only places a security reviewer needs to
  check for correct Electron API usage.
- The two engines are kept structurally separate per Phase 8 of the
  spec: different rule syntax, different data files
  (`resources/filterlists/starter.txt` vs `cosmetic-starter.txt`),
  different failure modes. A bug in one can't silently corrupt the other.

Cosmetic filtering is CSS-only by construction: `cssForHost()` can only
ever produce `selector { display: none !important; }` text, and
`isPlausibleSelector()` rejects any rule containing `{`, `}`, `<`, or
`>` before it's ever added to the engine — so even a corrupted or
malicious cosmetic list can't inject something other than a hide rule,
and never JavaScript.

## Brave adblock-rust engine (`adblock/braveEngine.js`)

Optional, additive layer preferred over `engine.js`/`cosmeticEngine.js`
when available — see `FILTERS.md` for the full picture, including what's
unverified (it's a native module; this environment has no network access
to install or exercise it) and what's deliberately not wired up
(uBlock Origin scriptlet resources, incremental generic-selector
hiding). Architecturally it follows the same isolation principle as the
two hand-rolled engines: `braveEngine.js` itself never assumes Electron
is available beyond `require('adblock-rs')` — the pure formatting/mapping
helpers (`cssFromHideSelectors`, `mapElectronResourceType`) are directly
unit-testable — and `sessionBridge.js`/`tabManager.js` remain the only
places that actually call into Electron APIs with its results. Every
call into the native module is wrapped in try/catch specifically so a
failure to load or an unexpected throw falls back to the hand-rolled
engines rather than breaking ad blocking or crashing the app.

## YouTube ad-skip (`sitescripts/youtubeAdSkip.js`)

Deliberately NOT part of `adblock/` — it solves a different problem
(in-player video ads that share a host/CDN with real content, which
neither domain-based network rules nor CSS-only cosmetic rules can
reach) using a different mechanism (polling the player's own DOM state
and clicking its skip control / seeking to the end via
`webContents.executeJavaScript`, run from `tabManager.js`'s `dom-ready`
handler right alongside `_applyCosmeticFilters`). It's the one place in
this codebase that injects JavaScript into a page rather than CSS or
network rules, so it's scoped as tightly as code review can make it:
fixed bundled script, `youtube.com`/`www.youtube.com` hostname check
only, gated behind its own Settings toggle stacked on top of the
existing per-site ad-blocking check. See `FILTERS.md` for the full
reasoning, and `SECURITY.md` for why this doesn't weaken the
CSS-only guarantee documented for `cosmeticEngine.js` — that guarantee
still holds; this is a separate, explicitly-labeled feature living
outside `adblock/` entirely.

## Extensions (`extensions.js`, `bold://extensions`)

Wraps Electron's actual documented extension-loading API
(`session.extensions.loadExtension` / the older flat
`session.loadExtension`, tried in that order — see `ExtensionManager._api()`)
rather than anything custom. Full picture, including what's scoped out
and the same "unverified in this environment" honesty note as the Brave
engine, lives in `EXTENSIONS.md` — the short version architecturally:

- `ExtensionStore` (in `store.js`) persists the list of extension folder
  paths + enabled state per profile, since Electron itself forgets
  loaded extensions on every restart.
- `ExtensionManager` (in `extensions.js`) is the only file that calls
  Electron's extension API directly — `main.js`'s IPC handlers and the
  `bold://extensions` page both go through it, never around it.
- Only the persistent normal profile gets one; `profile.extensions` is
  `null` for Incognito, enforced structurally (not just a UI toggle) —
  see `profile.js` and `EXTENSIONS.md`'s Incognito note.
- The toolbar's extension icon strip and `openExtensionPopupWindow` (in
  `main.js`) are additive UI on top of `ExtensionManager` — removing
  them wouldn't affect the underlying load/persist mechanism.

## bold:// scheme

Registered as a privileged, standard scheme (`internalPages.js`,
`protocol.registerSchemesAsPrivileged`, called at module load — before
`app.whenReady()`, as Electron requires). `protocol.handle('bold', ...)`
serves only a fixed allowlist of pages (`settings`, `about`) from a
single fixed directory (`src/renderer/internal/`) — never a path derived
from the request beyond that allowlist, so there's no traversal surface.

Two things stop a website from ever loading one of these pages with
internal privilege (Phase 18's "don't let websites register or spoof
these schemes," generalized to "don't let them navigate to these pages
either"):
1. `tabManager.js` blocks renderer-initiated navigation to `bold://`
   unconditionally: `will-navigate` covers the main frame,
   `will-frame-navigate` covers child frames, and `will-redirect` covers
   server redirects in either. Explicit main-process calls use `loadURL`,
   which does not emit `will-navigate` or `will-frame-navigate`, and need
   no one-shot allowance. Redirects after `loadURL` are still checked.
   Crossing between internal and website URLs replaces the tab's contents
   and navigation history, keeping the preload and JavaScript policy
   appropriate to each view.
2. Even if a tab's `WebContentsView` was originally created for a
   `bold://` page (and so has `internal-preload.js` attached), that
   preload only calls `contextBridge.exposeInMainWorld` when
   `location.protocol === 'bold:'` — checked fresh on every navigation,
   since Electron re-executes preload scripts per top-level navigation.
   Main-process IPC handlers for this surface (settings, permissions,
   clear-browsing-data) also independently check `isTrustedSender()` in
   `main.js` before doing anything, as defense in depth.

Download handling uses one `will-download` listener per session. Windows
subscribe with a requesting-contents ownership check, so only one window
chooses the save path and receives each download's updates. Closing a window
removes its subscription and item callbacks; private downloads are cancelled.
The last window to unsubscribe removes the session listener.

## Permissions (Phase 14)

`permissions.js` wires `session.setPermissionRequestHandler` /
`setPermissionCheckHandler` to `main.js`'s `promptUserForPermission`,
which sends the request to the *requesting tab's own window* (resolved
via `BrowserWindow.fromWebContents`) and waits for the toolbar's
in-app prompt panel to respond over IPC. Fullscreen is auto-allowed
(not treated as privacy-sensitive); every other permission
(camera/mic via `media`, geolocation, notifications, MIDI, clipboard)
prompts unless a decision was previously remembered in `PermissionStore`,
keyed by `origin|permission`, persisted per profile (in-memory only for
Incognito, same non-persistence pattern as history/bookmarks there).

## Profiles

- Normal profile: `session.fromPartition('persist:default')` — cookies,
  cache, storage on disk under Electron's userData directory, plus
  JSON-backed history/bookmarks/settings/permissions.
- Incognito: `session.fromPartition('incognito-<id>')` — no `persist:`
  prefix, so Electron keeps it in memory only. `profile.js` never gives
  an incognito `BrowserProfile` a `userDataDir`, so there is no code path
  that could accidentally persist private-session data to disk. This now
  also covers permission decisions, not just history/bookmarks/settings.

## Security posture

- Every `BrowserWindow`/`WebContentsView` sets `contextIsolation: true`,
  `nodeIntegration: false`, `sandbox: true`.
- The chrome window's preload (`chrome-preload.js`) exposes a fixed,
  named set of IPC actions via `contextBridge` — never a generic
  `ipcRenderer` passthrough.
- The tab content preload (`tab-preload.js`) exposes nothing.
- The internal-pages preload (`internal-preload.js`) exposes a fixed,
  named set of IPC actions, but only to documents whose
  `location.protocol` is `bold:` at the time the preload runs.
- Downloaded filenames are sanitized to a bare filename before being
  joined with the (possibly user-configured, but never page-controlled)
  downloads directory (`downloads.js`) — a suggested filename from a
  page is never trusted as a path.
- `webview` attachment is explicitly denied app-wide.
- Cosmetic filter rules are constrained to CSS selector text only (see
  above) — no path to script injection via a filter list.

See the CEF sibling project's `docs/threat-model.md` for the fuller
threat-model writeup this implementation follows the same principles as.
