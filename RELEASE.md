# Release process

## Automatic installers on every push

The [release workflow](.github/workflows/release.yml) runs on every push to any
branch, including pushes that change only documentation. It builds the latest
commit in the push; if several commits are pushed together, they produce one
release. A local `git commit` must be followed by `git push` for GitHub to run it.
Tag pushes do not trigger this workflow.

Windows, Linux, macOS Intel, and macOS Apple silicon runners each install the
locked dependencies with `npm ci`, run `npm test`, and build their installers:

| Platform | Architecture | Downloads |
| --- | --- | --- |
| Windows | x64 | `.exe` (NSIS) |
| Linux | x64 | `.deb`, `.AppImage` |
| macOS Intel | x64 | `.pkg` |
| macOS Apple silicon | arm64 | `.pkg` |

Only after all builds and tests succeed does a separate job publish a prerelease
in [GitHub Releases](https://github.com/Arjunr7019/Bold-Browser/releases).
Its tag uses `build-<run number>-<attempt>-<short commit SHA>` and points to the
exact built commit. Rerunning a workflow creates a separate release, so existing
downloads remain intact. Installer filenames include the application version,
platform, and architecture. The release includes `SHA256SUMS.txt`, the source
commit, branch, and build-log link. These automatic builds are marked as
prereleases and do not replace a stable release's Latest designation.

No personal access token is needed: the publishing job uses GitHub's built-in
`GITHUB_TOKEN` with `contents: write`. GitHub Actions must be enabled for the
repository, and repository/organization policies must allow the workflow's
actions and release permission. The workflow becomes active after these files
are committed and pushed. It can also be started from **Actions → Build and
release installers → Run workflow** once it exists on the default branch.

The installers are currently unsigned, and macOS packages are not notarized.
Automatic builds retain the existing optional native Rust engine behavior:
if its installation fails, the browser uses the required Ghostery fallback.
The automated unit tests do not replace the manual desktop and packaged-app
checks below.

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
5. Build and launch the Windows, Linux, and macOS packages on their target platforms.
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
