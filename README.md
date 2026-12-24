# Bold Browser

Bold Browser is a desktop browser built with Rust and Tauri 2. It uses Microsoft Edge WebView2 on Windows, WebKitGTK on Linux, and WKWebView on macOS.

## Run and build

Install Node.js, Rust, and the Tauri prerequisites for your platform. [Tauri prerequisites](https://tauri.app/start/prerequisites/)

```powershell
npm ci
npm start
npm test
npm run build
```

`npm run build` produces installers for the host platform in `src-tauri/target/release/bundle`. GitHub Actions tests and packages Windows x64, Linux x64, and universal macOS builds on branch pushes and pull requests to `main`.

After a push to `main`, GitHub publishes a release once every installer passes the build. The release description uses the commit message at the tip of `main`. Installers use the filename `bold-browser-<version>.<extension>`, such as `bold-browser-2.1.0.dmg`. The Windows installers are unsigned, and the macOS disk image contains an ad-hoc signed app without Apple notarization.

The Windows desktop smoke test exercises a debug build against a local fixture server using a temporary browsing profile.

```powershell
cargo build --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol
npm run test:desktop
```

## Browser features

- Tabs support duplicating, reopening, pinning, and muting. Use Ctrl+T for a tab, Ctrl+L for the address bar, Ctrl+Shift+T to reopen a tab, and Ctrl+Shift+N for a private window. Use Command in place of Ctrl on macOS.
- Open Settings, Extensions, History, Bookmarks, Downloads, or About through the toolbar or by entering a matching `bold://` address.
- Normal windows share a browsing profile. Private windows use ephemeral website storage, and private browsing history and bookmarks are disabled.
- Shields uses the Rust `adblock` crate with bundled EasyList and EasyPrivacy snapshots, an update cache, per-site switches, and request counters. Cosmetic hiding and experimental YouTube and Facebook protection are controlled through Settings and Shields.
- Unpacked extensions install through WebView2 and retain their enabled state in its normal profile. Compatible extensions that declare an action popup can open it from the toolbar. Extension support depends on WebView2’s extension APIs. [WebView2 extension API](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2profile7)

## Existing Electron profile

On first use, Bold can read settings, history, bookmarks, remembered permissions, and saved windows from a legacy Electron profile. On Windows, these profiles are under `%APPDATA%\Bold Browser\profiles\default` or `%APPDATA%\bold-browser\profiles\default`. Choose **Continue where you left off** in the Electron edition before migration to restore its saved windows on first launch.

The Tauri edition saves its browser profile in the application's local data directory. On Windows, this is `%LOCALAPPDATA%\com.boldbrowser.app\profile`. Set `BOLD_BROWSER_DATA_DIR` to an absolute path to select a separate location for Bold's settings, history, and session. Sign in to websites again after migration.

## Platform and engine limits

Network-level Shields filtering, Bold's permission prompts, and unpacked extensions use WebView2 on Windows. Linux and macOS support cosmetic Shields filtering and use WebKit's site permission behavior. On macOS, muting a tab suspends media playback.

## License

Bold Browser is licensed under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.txt) for filter and dependency attribution.
