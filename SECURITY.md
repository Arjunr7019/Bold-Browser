# Security Policy

- All windows/views run with `contextIsolation: true`, `nodeIntegration:
  false`, `sandbox: true`.
- The chrome-window preload exposes a fixed, named IPC surface via
  `contextBridge` — never a generic passthrough.
- The tab-content preload exposes nothing to visited-page JavaScript.
- The internal-pages preload (`bold://settings`, `bold://about`) exposes
  a fixed, named IPC surface, gated to `location.protocol === 'bold:'`
  at preload time, with an independent main-process-side check
  (`isTrustedSender()` in `main.js`) as defense in depth.
- `bold://` pages can only ever be reached via an explicit,
  main-process-controlled navigation (address bar, the Settings button,
  a tab's initial creation URL) — never a page-triggered link click or
  `location.href` change, subframe navigation, or server redirect. See
  `tabManager.js`'s `will-navigate`, `will-frame-navigate`, and `will-redirect` handlers
  and `docs/architecture.md`'s "bold:// scheme" section.
- Downloaded file paths are always derived from a sanitized bare
  filename joined to the downloads directory (user-configurable via
  Settings, never page-controlled) — a page-suggested path is never
  trusted directly.
- Permission prompts (camera/mic/location/notifications/etc.) always go
  through the in-app prompt UI — never auto-granted — except fullscreen,
  which is treated as non-privacy-sensitive. Remembered decisions are
  per-origin and per-permission, never a blanket "always allow this site
  everything."
- Cosmetic filter rules can only ever produce CSS selector text
  (`isPlausibleSelector()` rejects anything containing `{`, `}`, `<`,
  `>`) — never script injection, even from a corrupted filter list. There
  are two deliberate exceptions to this in the whole codebase, both
  narrowly scoped and documented in `FILTERS.md`:
  - `sitescripts/youtubeAdSkip.js` (YouTube player protection): a fixed,
    bundled script, never fetched or built from input. An isolated preload
    requests it through a narrow IPC handler that checks the actual main
    frame URL and owning tab. It runs at document start only on explicitly
    listed YouTube desktop/mobile/Music and youtube-nocookie hosts. It prunes
    known ad fields from player responses and handles visible player ads.
    No Electron/IPC API is exposed to page JavaScript.
  - `adblock/braveEngine.js`'s use of the Brave adblock-rust engine's
    `injected_script` (uBlock-Origin-style scriptlet resources matched
    for a URL): only non-empty when `useResources()` was explicitly
    called with resource definitions (not done by default — see
    `FILTERS.md`), so out of the box this is inert. If you do wire up
    real uBO resources, understand that you're then trusting whatever
    scriptlet source you loaded to run in every matching page's context
    — treat that resource source with the same care as any other code
    dependency.
  Both honor global and per-site blocking switches. YouTube protection also
  has its own Settings toggle and works independently of cosmetic filtering.
- `webview` attachment is denied app-wide.
- Filter-list updates use validate -> write-temp -> atomic-rename; a bad
  download never overwrites a working filter database.
- **Extensions are a distinct, much broader trust boundary than anything
  else in this app** — loading one means running its code with real
  capabilities in the browsing session, same as installing any browser
  extension anywhere. See `EXTENSIONS.md` for the full picture; the
  points that matter here:
  - Only the persistent normal profile can load extensions —
    `profile.extensions` is `null` for Incognito (Electron itself
    refuses to load extensions into an in-memory session, so this is
    enforced by Electron, not just this app's own check).
  - Extension management (`extensions:addUnpacked`, `setEnabled`,
    `remove`) goes through the same `isTrustedSender()` gate as
    settings/permissions — reachable only from the toolbar chrome window
    or a `bold://` page, never from web content.
  - Extension popup windows (`openExtensionPopupWindow` in `main.js`)
    are constructed with `webPreferences.session` set to the profile's
    own session — the same `contextIsolation`/`sandbox`/no-`nodeIntegration`
    defaults as every other window in this app, not a looser
    configuration just because the content is `chrome-extension://`.
  - This app does not vet, sandbox beyond Electron's own extension
    sandboxing, or review the contents of any extension you load — that
    responsibility sits with whoever picks the folder in "Load unpacked
    extension…".

## Reporting a vulnerability

(Placeholder — fill in with a real contact/process before any public
release.)
