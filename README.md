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

## What's NOT implemented yet

- HTTPS-upgrade *enforcement* (setting exists in Settings, not yet
  enforced — currently informational only)
- Third-party cookie blocking *enforcement* (setting exists, not wired
  into session cookie policy yet)
- Per-tab JavaScript enable/disable (setting is global + takes effect on
  next new tab, not the current one)
- Theme switching (setting stored, not applied to the UI yet)
- "Ask where to save downloads" (setting stored, not wired into the
  download flow yet)
- `bold://history`, `bold://bookmarks`, `bold://downloads`,
  `bold://newtab` pages (data/IPC already exists via the toolbar panels;
  dedicated internal pages for these aren't built yet)
- Code signing / auto-update
- App icons (see `resources/icons/`, placeholders only)

## Running it

```bash
npm install
npm start
```

Open Settings with the gear icon in the toolbar, or Ctrl+, .

## Testing

```bash
npm test
```

Runs both engines' regression suites headless (29 tests total: 15 for
the network `AdBlockEngine`, 14 for the `CosmeticFilterEngine` — no
Electron/Chromium required to run either, same "testable without
launching Chromium" property as the CEF sibling project's `IFilterEngine`).

## Packaging

```bash
npm run dist:win     # Windows NSIS installer
npm run dist:linux   # Linux AppImage + .deb
```

See `electron-builder`'s config in `package.json` under `"build"`. You'll
need to add real icons under `resources/icons/` (`icon.ico` for Windows,
`icon.png` for Linux) before a real release build.

## Architecture

See [`docs/architecture.md`](docs/architecture.md).

## License

See `LICENSE`. Electron/Chromium and any bundled filter lists retain
their own licenses — see `THIRD_PARTY_NOTICES.txt`.
