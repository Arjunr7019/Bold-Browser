# Release process

## Electron runtime maintenance

Review Electron updates every week and before each release. Dependabot is
configured to propose Electron dependency and lockfile updates weekly on GitHub.
Merge updates only after the checks below pass; publishing a dependency update
does not update already-installed copies of Bold Browser.

1. Check the [supported release schedule](https://releases.electronjs.org/schedule)
   and the [latest stable release](https://releases.electronjs.org/release?channel=stable).
   Use the latest stable patch in a supported major. Move to a supported major
   before the current major reaches end of life; `npm update` alone cannot cross
   the major boundary in the package's caret range. Review security releases
   promptly instead of waiting for the weekly check.
2. Review Electron's [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes)
   for every major crossed. Install the reviewed version with
   `npm install --save-dev electron@<version>`, and commit both `package.json`
   and `package-lock.json`. Use Node.js 24.22.1 or newer for dependency installation;
   `.nvmrc` records the development version.
3. Run `npm ci` to verify the lockfile, then `npx --no-install install-electron`.
   Electron 42 and newer download the desktop binary on first use; prefetch it
   here so testing and offline packaging use the reviewed binary.
4. Run `npm ls electron`, `npm test`, `npm run test:runtime:electron`,
   `npm run test:windows:electron`, `npm run test:adblock:electron`, and
   `npm run test:youtube:electron`.
   Electron tests must run as desktop Electron, with `ELECTRON_RUN_AS_NODE`
   unset. In PowerShell: `$env:ELECTRON_RUN_AS_NODE = $null`.
5. Build and launch the Windows and Linux packages on their target platforms.
   Check navigation, internal pages, sandboxed preloads, extensions, downloads,
   and normal/private sessions. Test the optional native Rust engine separately
   when available; fallback-engine success does not establish native support.
6. Run `npm audit` and review runtime versus build-tool advisories. Record the
   Electron, Chromium, and Node versions and test results in release notes,
   then distribute a rebuilt browser so users receive the updated runtime.

The 24 October 2026 migration targets Electron 45.0.0, the current stable release
at the time of verification. Browser navigation uses `webContents.navigationHistory`,
and event handlers use the current Electron event details objects. No sandbox,
context isolation, or Node-integration protections are relaxed for the upgrade.

## Distribution checklist

Before publishing, configure code signing, finalize the privacy/security contact
documents, retain third-party notices and maintained filter lists, and verify the
packaged browser launches. Automatic updates are not implemented yet, so a new
installer/download must be published for users to receive each runtime update.
