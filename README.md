# Bold Browser

Bold Browser is a Windows desktop browser built with Rust, Tauri 2, and Microsoft Edge WebView2. It retains the original toolbar, settings pages, and branding. Node.js runs the development CLI and desktop smoke test.

## Run and build

Install Node.js, the Rust MSVC toolchain, Microsoft C++ Build Tools with a Windows SDK, and the WebView2 Evergreen Runtime. Tauri’s Windows setup guide covers the build tools and the additional Windows features required for MSI packaging. [Tauri prerequisites](https://tauri.app/start/prerequisites/)

```powershell
npm ci
npm start
npm test
npm run build
```

`npm run build` produces Windows NSIS and MSI installers in `src-tauri/target/release/bundle`.

To exercise the actual Windows app against a local fixture server, build a debug executable and run the desktop smoke test. It uses temporary browser data and a loopback DevTools connection.

```powershell
cargo build --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol
npm run test:desktop
```

## Browser features

- Tabs support duplicating, reopening, pinning, muting, and native WebView2 rendering. Use Ctrl+T for a tab, Ctrl+L for the address bar, Ctrl+Shift+T to reopen a tab, and Ctrl+Shift+N for a private window.
- Open Settings, Extensions, History, Bookmarks, Downloads, or About through the toolbar or by entering a matching `bold://` address.
- Normal windows share a WebView2 profile. Private windows each use an InPrivate profile in a temporary folder. Private browsing history and bookmarks are disabled.
- Shields uses the Rust `adblock` crate with bundled EasyList and EasyPrivacy snapshots, an update cache, per-site switches, and request counters. Cosmetic hiding and experimental YouTube and Facebook protection are controlled through Settings and Shields.
- Unpacked extensions install through WebView2 and retain their enabled state in its normal profile. Compatible extensions that declare an action popup can open it from the toolbar. Extension support depends on WebView2’s extension APIs. [WebView2 extension API](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2profile7)

## Existing Electron profile

On first use, Bold can read settings, history, bookmarks, remembered permissions, and saved windows from a legacy profile under `%APPDATA%\Bold Browser\profiles\default` or `%APPDATA%\bold-browser\profiles\default`. Choose **Continue where you left off** in the Electron edition before migration to restore its saved windows on first launch.

The Tauri edition writes to `%LOCALAPPDATA%\com.boldbrowser.app\profile` by default. Set `BOLD_BROWSER_DATA_DIR` to an absolute path to select a separate browsing profile. WebView2 creates a fresh website storage profile. Sign in to websites again and reinstall any unpacked extensions you use.

## Platform and engine limits

This edition targets Windows. The Electron release’s Linux and macOS builds would require WebKit integrations for request filtering, permission prompts, downloads, extension management, and other platform APIs. WebView2 manages its own third-party cookie policy. The in-player ad scripts, cosmetic rules, and extension behavior vary by site and engine version.

See [third-party notices](THIRD_PARTY_NOTICES.txt) for filter and dependency attribution.
