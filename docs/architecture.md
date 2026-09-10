# Bold Browser (Electron) — Architecture

## Process model

Electron already gives a Chromium multi-process split (main / renderer /
GPU / utility). Bold Browser's own code sits in two places:

```
Main process (Node.js, privileged — src/main/)
 ├─ main.js            — app lifecycle, window creation, IPC handlers
 ├─ tabManager.js       — tab state + WebContentsView lifecycle (per window)
 ├─ profile.js          — normal vs incognito session partitions
 ├─ store.js            — JSON-backed settings/history/bookmarks/permissions
 ├─ downloads.js         — safe download handling
 ├─ permissions.js       — permission prompt routing + remembered decisions
 ├─ internalPages.js     — bold:// privileged scheme (settings, about)
 └─ adblock/
     ├─ engine.js          — pure AdBlockEngine (network), no Electron dependency
     ├─ cosmeticEngine.js  — pure CosmeticFilterEngine (element hiding), isolated from engine.js
     ├─ filterListManager.js — fetch/validate/atomic-swap filter lists
     └─ sessionBridge.js   — the ONLY file coupling engine.js to Electron's webRequest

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
  (29 tests total, see `test/`).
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
1. `tabManager.js`'s `will-navigate` handler blocks any renderer-initiated
   navigation to `bold://` unless a one-shot `_internalNavAllowed` flag
   was just armed by an explicit main-process call (`navigate()` from the
   address bar / Settings button, or the tab's own initial creation URL).
2. Even if a tab's `WebContentsView` was originally created for a
   `bold://` page (and so has `internal-preload.js` attached), that
   preload only calls `contextBridge.exposeInMainWorld` when
   `location.protocol === 'bold:'` — checked fresh on every navigation,
   since Electron re-executes preload scripts per top-level navigation.
   Main-process IPC handlers for this surface (settings, permissions,
   clear-browsing-data) also independently check `isTrustedSender()` in
   `main.js` before doing anything, as defense in depth.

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
