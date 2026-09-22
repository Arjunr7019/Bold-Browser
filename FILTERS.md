# Filter Lists

Bold Browser has two independent, isolated filter engines (Phase 8):

## Network filtering (`src/main/adblock/engine.js`)

Supports a subset of established adblock filter syntax:

    ||domain.tld^
    ||domain.tld^$third-party
    ||domain.tld^$script,image
    @@||domain.tld^
    ! comment

`resources/filterlists/starter.txt` is a small, hand-written, illustrative
bundled fallback used only before the first successful list download —
it is NOT a maintained blocklist and must not be shipped as if it were
one.

## Cosmetic filtering (`src/main/adblock/cosmeticEngine.js`)

A separate rule syntax, separate data, separate engine — deliberately not
sharing code or data with network filtering:

    ##selector              (hide on every site)
    domain.tld##selector    (hide only on domain.tld + subdomains)
    domain.tld#@#selector   (exception)
    ! comment

Only ever produces CSS (`selector { display: none !important; }`) —
never JavaScript. `isPlausibleSelector()` rejects any rule containing
`{`, `}`, `<`, or `>` before it's added to the engine, so a corrupted or
malicious list can't smuggle in anything other than a hide rule.
`resources/filterlists/cosmetic-starter.txt` is the same kind of
small illustrative bundled fallback as the network starter list — not a
maintained list.

## YouTube in-player video-ad skipping (`src/main/sitescripts/youtubeAdSkip.js`)

Neither engine above can touch YouTube's actual in-player video ads —
they're served from the same `googlevideo.com` player/CDN paths as
regular video, so there's no domain or selector that tells them apart
without breaking playback (see the network-filtering note earlier in
this file). Reaching them at all requires watching the player's own
"an ad is showing" state from inside the page and clicking its skip
button or seeking the ad to its end — which needs a small script running
in the page's context, not just a CSS or network rule.

This is architecturally a deliberate, narrow exception to "filtering
only ever produces CSS, never script" (true of both engines above and
called out in `SECURITY.md`):

- Only ever runs on `youtube.com` / `www.youtube.com` (`isYouTubeHost`).
- The injected script is the fixed string in `youtubeAdSkip.js` —
  never fetched from the network or built from any input.
- It only reads the player's own DOM state and interacts with the
  existing `<video>` element (click skip / seek to end); it doesn't read
  page data, send anything anywhere, or run on any other site.
- Gated behind its own Settings toggle (**Ad blocking → "Skip in-player
  YouTube video ads"**, default on) *in addition to* the general
  per-site ad-blocking check `cosmeticEngine` already uses — turning off
  either one disables it for that site.

This approach — hide the surrounding ad UI with CSS, and separately poll
the player for its ad-showing state to click skip / fast-forward the
actual video ad — is a long-documented, widely used userscript
technique (the request to build this named
[antonlam/youtube-adblock-javascript](https://github.com/antonlam/youtube-adblock-javascript),
an MIT-licensed Tampermonkey script collection, as a reference for the
general approach). The code here is an original implementation of that
general technique, not a copy of that or any other specific script.

**Limitations, stated plainly:** this is best-effort. YouTube changes
its page markup and player class names over time, and any of the
selectors in `youtubeAdSkip.js` can stop matching after a YouTube
update, silently making this feature a no-op until the selectors are
refreshed. It also can't do anything about server-side measures YouTube
may take against ad-blocking detection generally.

**Diagnosing "ads are still playing":** the detection logic uses several
redundant signals (not just one class name) specifically because of the
above, but if YouTube changes enough of its markup at once, all of them
can still go stale simultaneously. This is observable, not a black box:
open DevTools on the YouTube tab (**F12**, or **Ctrl+Shift+I**, or the
toolbar's DevTools control — `tabManager.js`'s `toggleDevTools`) and
check the Console for lines prefixed `[BoldAdSkip]`:
- `active on <url>` on page load confirms the script actually injected
  (if you never see this, the problem is upstream of detection — check
  Settings → Ad blocking → "Skip in-player YouTube video ads" is on,
  and that ad blocking isn't disabled for youtube.com specifically via
  the Shields panel).
- `ad detected, attempting skip` / `clicked skip button` / `no skip
  button yet, seeked ad to end` confirm detection IS firing and taking
  action — if ads still visibly play despite these appearing, the issue
  is likely that YouTube served a different ad delivery path than this
  handles (e.g. a mid-roll variant), not that detection failed.
- If NEITHER the `active on` line nor any ad-related line ever appears
  while an ad is actually on screen, that's the actual "selectors are
  stale" case — the fix is updating the selectors in
  `sitescripts/youtubeAdSkip.js`'s `detectAdShowing()`/`findSkipButton()`
  against YouTube's current live markup (inspect the ad player's actual
  class names in DevTools' Elements panel while an ad is showing, and
  swap them in).

## Brave adblock-rust engine (`src/main/adblock/braveEngine.js`) — optional, preferred when available

The two engines above are hand-rolled and deliberately support only a
small, self-defined subset of filter syntax. [Brave's `adblock-rust`
engine](https://github.com/brave/adblock-rust) (npm package `adblock-rs`,
MPL-2.0) is the real thing: it's what actually powers ad blocking in the
Brave browser, and it supports the *full* Adblock Plus / uBlock Origin
filter syntax — every network-rule option, full cosmetic filtering, and
uBlock-Origin-style **scriptlet injection** (JavaScript "resources" that
a matched rule can ask to run on a page — e.g. neutralizing an
ad-insertion API at the source, which is a materially stronger technique
against sites like YouTube than DOM polling after the fact).

**How it's wired in, and why it's additive, not a replacement:**
- `sessionBridge.js` prefers the Brave engine's `check()` for network
  blocking when one was successfully built for the profile; if not
  (native module unavailable, or nothing built yet), it falls back to
  the hand-rolled `AdBlockEngine.match()` — ad blocking keeps working
  either way.
- `tabManager.js`'s `_applyBraveEngineCosmetics` queries
  `engine.urlCosmeticResources(url)` on every navigation and applies
  `hide_selectors` as CSS (same as `_applyCosmeticFilters`, just from a
  richer rule set) and, if present, injects `injected_script` via
  `executeJavaScript` — gated behind the exact same per-site
  ad-blocking check as the hand-rolled cosmetic engine.
- `FilterListManager` now points at real, actively maintained lists by
  default (EasyList + EasyPrivacy — see `main.js`'s
  `getFilterListManager`) instead of the old placeholder URL, so there's
  real rule content — including whatever YouTube-targeted network and
  scriptlet rules those lists ship — for the Brave engine to work with
  once fetched.

**What this does NOT include, and why:**
- **uBlock Origin's scriptlet/redirect resource files are not bundled.**
  `injected_script` only ever gets populated when the engine's
  `useResources()` was called with actual uBO-format resource
  definitions (scriptlet source code). Those files live in the uBlock
  Origin GitHub repository and would need to be fetched, license-tracked,
  and kept up to date — none of which this offline development
  environment could respectably do without fabricating content. The
  extension point is built (`braveEngine.js`'s
  `loadUBlockResourcesFromDisk()`, wrapping the native module's own
  `uBlockResources()` helper) but nothing calls it by default. Without
  this, you still get full network blocking and CSS-based cosmetic
  hiding from real lists — just not scriptlet injection.
- **`hidden_class_id_selectors`-based incremental generic hiding is not
  implemented.** adblock-rust's design deliberately holds back its
  largest bucket of generic class/id-based hiding rules from
  `urlCosmeticResources()` and expects the caller to run a
  `MutationObserver` in the page, watch for new classes/ids appearing,
  and query `hidden_class_id_selectors()` incrementally. That's real,
  non-trivial page-side JS plus an IPC round-trip per batch of new
  classes/ids — not built here. `hide_selectors` (returned directly)
  still applies without it; this is a narrower gap than it sounds, but a
  real one.

**⚠️ Unverified when written, now confirmed to fail without Rust — read
this before assuming it works out of the box:** `adblock-rs` is a native
Rust module. This project's environment has no network access, so
initially `npm install` was never run against it here — the integration
was only checked line-by-line against the published Neon binding source
and Rust source for method names, argument order, and JSON field names
(see the comments at the top of `braveEngine.js` for exactly what was
verified and how).

When actually run on a real machine, `npm install` attempted to compile
`adblock-rs` from source (no prebuilt binary matched) and failed with
`'cargo' is not recognized` — no Rust toolchain installed. Two things
were fixed in response:

1. `adblock-rs` moved to `optionalDependencies` in `package.json`, so a
   build failure for it no longer fails `npm install` for the rest of
   the app.
2. `scripts/postinstall.js` replaced the bare `electron-rebuild -f -w
   adblock-rs` postinstall command — it now checks whether `adblock-rs`
   actually installed before attempting the Electron-ABI rebuild step,
   and never exits non-zero either way, so a rebuild failure can't take
   `npm install` down a second time either.

With both fixes, `npm install` should succeed either way — with or
without Rust installed. Without Rust (or without a matching prebuilt
binary), `adblock-rs` simply won't be present, every call site in
`braveEngine.js` catches that, and ad blocking runs on the hand-rolled
engines only. This fallback path has now been observed for real (the
`optionalDependencies` skip + graceful `braveEngine.isAvailable() ===
false` path), not just reasoned through — but the *success* path (Brave
engine actually loaded and running) still has not been, since that
requires either a matching prebuilt binary or a working Rust toolchain
on the machine running the install, neither of which has been confirmed
yet. To get it: install Rust via https://rustup.rs/ and re-run `npm
install`.

## Before a real release

- Confirm `adblock-rs` actually builds/loads on every platform you ship
  — either a prebuilt binary is available for it, or your build
  environment has Rust installed — and that the `postinstall` rebuild
  step succeeds. If neither holds for a platform, the app still works,
  just without the Brave engine's benefit on that platform — decide if
  that's acceptable for release or if it needs to be a hard requirement.
- Decide whether to wire up real uBlock Origin scriptlet/redirect
  resources (see above) — check their license terms and record them in
  `THIRD_PARTY_NOTICES.txt` if you do.
- Record EasyList's and EasyPrivacy's licenses in `THIRD_PARTY_NOTICES.txt`
  (already noted there, but confirm before shipping) — these are now the
  default fetched lists, not just an illustrative example.
- Consider adding a `FilterListManager`-style download/validate/atomic-swap
  pipeline for the cosmetic starter list too (currently loaded directly
  from the bundled file only).
- Never bypass `FilterListManager`'s validate -> atomic-swap pipeline for
  the network list.
