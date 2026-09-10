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
  `>`) — never script injection, even from a corrupted filter list.
- `webview` attachment is denied app-wide.
- Filter-list updates use validate -> write-temp -> atomic-rename; a bad
  download never overwrites a working filter database.

## Reporting a vulnerability

(Placeholder — fill in with a real contact/process before any public
release.)
