# Extensions

Bold Browser can load Chrome extensions using Electron's real,
documented extension-loading API. Read this whole page before assuming
it works like Chrome's own extension system — there are real, deliberate
differences, not bugs to be fixed later.

## The one thing to understand first: no Chrome Web Store

**There is no "browse and install from the Chrome Web Store" here, and
there never will be one bolted on.** Straight from Electron's own docs:

> Electron does not support arbitrary Chrome extensions from the store,
> and it is a non-goal of the Electron project to be perfectly
> compatible with Chrome's implementation of Extensions.
> Electron only supports loading unpacked extensions (i.e. `.crx` files
> do not work).

The Chrome Web Store's one-click install is a Google-controlled
distribution mechanism tied to actual Chrome — it's why Edge, Brave,
Vivaldi, and every other Chromium-based browser that isn't Chrome itself
also has to implement their own separate extension install flow, not a
Web Store integration. Bold Browser does the same thing Electron
actually supports: loading an **unpacked** extension — a folder
containing `manifest.json` — exactly the mechanism behind Chrome's own
"Developer mode → Load unpacked."

## How to actually get an extension's files

Since there's no store browsing, here are the real, legitimate ways to
get an unpacked folder:

1. **Open-source extensions on GitHub**: many publish their source
   directly as a ready-to-load folder. Clone/download it, point "Load
   unpacked extension…" (in `bold://extensions`) at the folder
   containing its `manifest.json`.
2. **An extension you already use in real Chrome**: Chrome downloads
   every installed extension (Web Store or not) and keeps its unpacked
   files on disk under its own profile folder, e.g.:
   - Windows: `%LOCALAPPDATA%\Google\Chrome\User Data\Default\Extensions\<extension-id>\<version>\`
   - macOS: `~/Library/Application Support/Google/Chrome/Default/Extensions/<extension-id>/<version>/`
   - Linux: `~/.config/google-chrome/Default/Extensions/<extension-id>/<version>/`

   Pointing Bold Browser's "Load unpacked" at that folder loads the same
   files locally — you're not circumventing anything, the extension is
   already legitimately on your own machine because you installed it
   through your own Chrome. This is the same category of technique
   Brave/Edge/Vivaldi users use for "sideloading."
3. **A downloaded `.crx`**: Electron can't load these directly. A `.crx`
   is just a zip with a signature header prepended — extracting it with
   a `.crx`-aware unzip tool gives you an unpacked folder. This project
   doesn't bundle a `.crx` extractor (see "What's deliberately not
   built" below).

## What's implemented

- `bold://extensions` — a management page: list, "Load unpacked
  extension…" (native folder picker), enable/disable toggle, remove,
  inline error display if an extension failed to load.
- Extensions persist across restarts. Electron itself does **not**
  remember loaded extensions between app launches — `loadExtension()`
  has to be called again every time. `ExtensionStore` (in `store.js`)
  keeps the list of folder paths + enabled state in a JSON file per
  profile, and `ExtensionManager.loadPersisted()` (in
  `src/main/extensions.js`) reloads every enabled one when the profile's
  session is set up.
- A toolbar icon strip: any currently-loaded, enabled extension that
  declares a popup (`action.default_popup` in its manifest, MV3, or
  `browser_action.default_popup`, MV2) gets a clickable icon next to the
  address bar. Clicking opens that popup in its own small window.
- A puzzle-piece button in the toolbar opens `bold://extensions`
  directly, same idea as Chrome's own extensions menu.

## What's scoped out deliberately (not bugs — read before filing one)

- **Incognito**: extensions are not available in Incognito windows, full
  stop. This isn't a missing feature — Electron itself throws if you
  call `loadExtension()` on an in-memory session ("Loading extensions
  into in-memory (non-persistent) sessions is not supported").
  `profile.extensions` is `null` for Incognito profiles specifically so
  every call site has to handle "not available" rather than silently
  no-op against a fake API — see `profile.js`.
- **No `.crx` download/extraction.** Building a Chrome-Web-Store scraper
  or `.crx` downloader wasn't attempted — beyond the engineering effort,
  it edges toward circumventing a distribution mechanism Google
  restricts to actual Chrome, which isn't something to build without a
  much closer look at the terms involved than an offline coding session
  can give it. The "point it at Chrome's own extracted files" path above
  gets you the same result without that question ever coming up.
- **Popup windows are a plain approximation**, not pixel-parity with
  Chrome: fixed size, not anchored to the click position, no
  auto-closing when you click elsewhere. See `openExtensionPopupWindow`
  in `main.js`.
- **No badge text, no context menu items, no `chrome.action.onClicked`
  wiring for extensions without a declared popup.** Only the popup path
  is wired up. An extension with a `browser_action`/`action` but no
  `default_popup` (relying purely on a background-script click handler)
  won't do anything when you click its icon here.
- **No options-page UI, no update checking.** Extensions load once and
  stay exactly as loaded; there's no "check for updates" since there's
  no store to check against.

## ⚠️ Unverified — read before assuming any of this works out of the box

Same honesty boundary as the Brave `adblock-rust` integration (see
`FILTERS.md`): this project's environment has no way to launch Electron
or load a real extension into it, so none of this has been exercised
against a live extension. What's been done instead is verifying the
exact API surface against Electron's own published documentation
(`session.extensions.loadExtension` / the older flat
`session.loadExtension`, `removeExtension`, `getExtension`,
`getAllExtensions`, and the `allowFileAccess` option) and building
defensively around version uncertainty — `ExtensionManager._api()`
tries the namespaced API first and falls back to the flat one, since
this environment can't pin down which one a given installed Electron
version expects.

Electron's own docs are explicit that extension API support is
**partial and provisional**: "Other APIs may additionally be supported,
but support for any APIs not listed here is provisional and may be
removed." In practice this likely means:
- Simple extensions (content-script tools, CSS/theming injectors,
  simple note-taking or clipboard helpers, many ad-blocker-style
  extensions) are the most likely to work close to as-expected.
- Extensions leaning heavily on MV3 service workers, complex
  `chrome.*` API surfaces (sync storage, complex messaging, native
  messaging, identity/OAuth flows), or Chrome-specific UI integration
  points are the most likely to partially fail or not run their full
  functionality.
- There is no way to know which category a given extension falls into
  without actually loading it and trying it.

If you load an extension and something doesn't work, that's genuinely
useful signal — but it may be an Electron extension-API limitation
rather than a bug in this integration specifically. `F12`/Ctrl+Shift+I
DevTools (see the earlier round's fix) works on extension popup windows
too, same as regular tabs — check the console there first.

## Security note

Loading an extension means running its code with real capabilities in
your browsing session — the same trust model as installing any browser
extension anywhere. Only load extensions whose source you trust. See
`SECURITY.md` for how this fits into the rest of the app's trust
boundaries.
