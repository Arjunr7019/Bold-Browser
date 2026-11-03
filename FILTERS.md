# Ad blocking

The browser prefers the Brave adblock-rust engine supplied in
`adblock-rust-master.zip`. Its unmodified source package is pinned in
`vendor/adblock-rs-0.13.3.tgz`; see `vendor/README.md`.

If the native addon cannot build or load, the browser uses
`@ghostery/adblocker` with the same complete filter lists. The old limited
handwritten network parser is retained for its existing tests, but is no longer
used by the browser. Startup logs and `adblock:getState` report which engine is
active rather than hiding a native load failure.

## Filter lists

Full EasyList and EasyPrivacy snapshots from the archive ship in
`resources/filterlists`. Blocking therefore works on first launch and offline,
before a download completes. Each list independently uses a valid cached copy
or its bundled snapshot. See that directory's README for versions and licenses.

`bold-supplemental.txt` adds locally maintained blocks for reported hosts,
including specific Google, TikTok, Yandex, Yahoo, Xiaomi, Huawei and Apple
endpoints. Both engines load these host-scoped rules alongside the upstream
lists at startup and after updates. They cover all request types and first-party
requests as well as third-party requests. Global and per-site protection
switches continue to apply.

The reported `adblock.turtlecute.org` checks have site-scoped script rules in
the supplemental list and static/dynamic cosmetic selectors in
`cosmetic-starter.txt`. Run `npm run test:filter-coverage:electron` to verify
them through production tabs, CSS injection and request filtering with local
responses, both network engines, and normal/private profiles.
The reported Adblock Tester screenshot matches https://adblocktester.pages.dev/.
Its four `ads.js`, `pagead.js`, `advertisement.js` and `analytics.js` probe filenames
(including query strings) are covered on both test domains. Scoped cosmetic
rules cover its ad-shaped bait elements as well. These filename rules leave
ordinary sites' same-named scripts available.

The browser refreshes missing/stale lists in the background on startup, then
checks every 24 hours. Settings can also request a refresh. Downloads follow
bounded HTTPS redirects, enforce a 30-second deadline and 15 MiB size limit, and
validate the response before replacing the cache. Failed downloads retain
working lists; overlapping update requests share one operation. Updates rebuild
both engines for every open profile.

Network filtering runs in each normal/private session. It uses the requesting
frame as the rule source, and the top-level page for site switches and counters.
Normal windows share their engine, switches, and statistics; private profiles
remain separate. Both native and fallback paths honor global/site switches.
Reload the page after changing protection to re-fetch previously blocked assets.

## Building the supplied Rust addon

The archive pins Rust 1.98 via `rust-toolchain.toml`. On Windows x64, the
project's build command uses Rust's GNU toolchain and its bundled linker.
Visual Studio and the Windows SDK are not required for this addon. Install
[Rustup](https://rust-lang.org/tools/install/) if needed, then run:

```sh
rustup toolchain install 1.98-x86_64-pc-windows-gnu --profile minimal
npm install --include=optional
npm run build:adblock
```

`build:adblock` selects GNU only for its child process, without changing your
global Rust default or the upstream source. It uses the supplied Cargo lockfile,
copies the compiled addon to `node_modules/adblock-rs/js/index.node`, and fails
if the native blocking self-test fails. On other platforms it uses Rust 1.98
with the platform's native linker. `RUSTUP_TOOLCHAIN` can override the selection.

If npm previously omitted the optional package, install it again. If npm blocks
the upstream install script, you can install without scripts and explicitly
build this addon:

```sh
npm install --include=optional --ignore-scripts
npm run build:adblock
```

The upstream install script may still select your default MSVC toolchain;
`npm run build:adblock` is the explicit GNU build path on Windows x64.

The addon uses Neon `napi-1` (Node-API), not a Node/V8-version-specific ABI.
It does not need `electron-rebuild`. Packaging unpacks its native files from
ASAR. The compiler is needed when building the addon, not by end users of a
packaged application containing the built binary.

If a native binary is unavailable, the browser continues with Ghostery.
`node scripts/postinstall.js --require-native` verifies native blocking with
a failing exit status when the addon cannot load or its self-test fails.

## Verification

```sh
npm test
npm run test:adblock:electron
npm run test:adblock:electron -- --require-native
```

The Electron smoke test uses hidden windows, an isolated profile under
`build/adblock-smoke`, and a local HTTP server. It checks actual Chromium
cancellation, allowed requests, both switches, counters, normal sessions, and
private sessions without depending on external DNS failures.
Reported host probes use local HTTPS protocol responses to verify cancellation
before dispatch with both Ghostery and the available Rust engine.
The `--require-native` variant fails instead of accepting the Ghostery fallback.

## Scope

Facebook protection combines isolated DOM filtering with a document-start helper
on `facebook.com`, `www.facebook.com`, `web.facebook.com` and `m.facebook.com`.
Recognizable sponsored feed/Reels/Marketplace records and sidebar ad units are
removed from bootstrap JSON and GraphQL JSON/text/line-stream responses, including
fetch and XHR. Known in-stream ad metadata is removed without blocking shared
GraphQL requests or changing content video URLs, pagination or playback position.
DOM filtering hides clearly labelled sponsored cards and sidebar ad links, watches
for newly inserted/recycled posts, and restores original styles when disabled.
Global/site switches control both helpers; the cosmetic switch controls only DOM
hiding. No browser API or DOM-filter control object is exposed to the website.

Run `npm run test:facebook:electron` for local production-tab tests with both
engines and normal/private profiles. This verifies known payload/DOM fixtures,
not every live logged-in feed. Unlabelled or server-stitched ads without distinct
metadata can still get through; Facebook layout/data changes may need new rules.
Reference for current ad record shapes:
https://github.com/uBlockOrigin/uAssets/blob/master/filters/quick-fixes.txt

Network filtering is supplemented by a bundled YouTube protection script.
The isolated preload installs it in the main world before the first page script.
It strips adPlacements/playerAds/adSlots from recognized initial player data,
JSON parsing, fetch JSON responses, and XHR JSON responses, preserving content
stream data. It stays installed through YouTube's same-document navigation.

If an ad still reaches the player, the helper clicks a visible skip control or
seeks the active ad to its end. Hidden ad controls do not count as an active ad.
Muting is temporary and restores the video's previous state when the ad clears
or protection is disabled. Playback error and consent messages remain visible.
Global, site, and YouTube switches apply immediately; disabling cosmetic
filtering does not disable video protection. Reload to obtain fresh player data
after disabling protection, since already removed ad metadata cannot be restored.

The preload exposes no Electron APIs to the page. A narrow synchronous IPC
handler verifies the actual frame URL and owning browser tab before providing
the fixed bundled script. Desktop, mobile, Music, and youtube-nocookie top-level
pages are covered. Third-party embedded subframes are not injected.

Run `npm run test:youtube:electron` for controlled Chromium tests of both preload
paths, document-start ordering, player JSON, media state, SPA navigation, and
switches. `electron scripts/youtube-live-check.js [YouTube watch URL]` runs an
optional muted, signed-out live diagnostic in an isolated profile. Add
`--disabled` for a comparison without blocking. Inspect the JSON under
`build/adblock-smoke` for playback state and response-cleanup counts.

Server-inserted ads without distinguishable player metadata/state can still
get through. This does not implement all of Brave/uBlock Origin's maintained
YouTube countermeasures or guarantee ad-free playback for every account.
Native host-specific cosmetics are available when Rust loads; full dynamic
cosmetic discovery and generic scriptlet/redirect resource bundles remain absent.

A synthetic site's percentage includes list-specific telemetry hosts and
cosmetic tests; it is not a guarantee of real-world coverage. The supplemental
rules cover explicitly reported hosts. No blanket googlevideo.com block is used.
