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
  `location.href` change. See `tabManager.js`'s `will-navigate` handler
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
  - `sitescripts/youtubeAdSkip.js` (YouTube in-player ad skipping): a
    fixed, bundled script — never fetched or built from input — injected
    only when the tab's hostname is `youtube.com`/`www.youtube.com`.
  - `adblock/braveEngine.js`'s use of the Brave adblock-rust engine's
    `injected_script` (uBlock-Origin-style scriptlet resources matched
    for a URL): only non-empty when `useResources()` was explicitly
    called with resource definitions (not done by default — see
    `FILTERS.md`), so out of the box this is inert. If you do wire up
    real uBO resources, understand that you're then trusting whatever
    scriptlet source you loaded to run in every matching page's context
    — treat that resource source with the same care as any other code
    dependency.
  Both only run when the general per-site ad-blocking check passes
  (`cosmetic.isEnabledForHost`); the YouTube script additionally has its
  own dedicated Settings toggle on top of that.
- `webview` attachment is denied app-wide.
- Filter-list updates use validate -> write-temp -> atomic-rename; a bad
  download never overwrites a working filter database.

## Reporting a vulnerability

(Placeholder — fill in with a real contact/process before any public
release.)
