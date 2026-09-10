# Packaging

Uses `electron-builder`, configured in `package.json` under `"build"`.

- Windows: NSIS installer (`npm run dist:win`)
- Linux: AppImage + `.deb` (`npm run dist:linux`)

Before a real release build:
- Add real icons: `resources/icons/icon.ico` (Windows), `icon.png`
  (Linux) — placeholders only right now.
- Fill in code-signing configuration (never commit signing keys/certs to
  this repository).
- Decide on an auto-update mechanism (e.g. `electron-updater`) — not
  wired up in this v1.
