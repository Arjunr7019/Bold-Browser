'use strict';

/**
 * youtubeAdSkip.js — a targeted, site-specific feature, architecturally
 * distinct from the generic engines in adblock/.
 *
 * WHY THIS IS SEPARATE FROM adblock/cosmeticEngine.js:
 * cosmeticEngine.js is domain-agnostic and, by design, can only ever
 * produce CSS (`display: none`) — never script — which is the security
 * boundary documented in docs/architecture.md and SECURITY.md. YouTube's
 * in-player video ads can't be reached that way at all: the ad and the
 * real video share the same player element and the same googlevideo.com
 * CDN paths (see FILTERS.md's note on this), so there is no selector or
 * network rule that distinguishes them. The only way to skip them is to
 * observe the player's own "an ad is showing" state from inside the page
 * and either click YouTube's own skip button or fast-forward the ad —
 * which requires running JavaScript in the page's context, not just
 * hiding elements with CSS.
 *
 * This is therefore the one deliberate exception to "cosmetic filtering
 * is CSS-only" in this codebase, and it's scoped as tightly as possible:
 * - Only ever injected into youtube.com / www.youtube.com (isYouTubeHost).
 * - The injected script is this fixed, bundled string — never fetched
 *   from the network or built from user/remote input.
 * - It only reads the player's DOM state and clicks/seeks the existing
 *   <video> element; it never reads page data, never sends anything
 *   anywhere, and never touches other sites.
 * - It's gated behind its own Settings toggle (youtubeAdSkipEnabled,
 *   default on) *in addition to* the general ad-blocking-for-this-site
 *   check tabManager.js already applies for cosmetic filtering — turning
 *   off either one disables it.
 *
 * Approach (hide obvious ad UI via CSS, skip video ads via a polling
 * loop that clicks YouTube's own skip control or seeks to the end) is a
 * long-documented, widely-used userscript technique — this is an
 * original implementation of that general approach, not a copy of any
 * particular script. See FILTERS.md for the acknowledgement of what
 * prompted this feature and its limitations (YouTube changes its DOM
 * fairly often, so the selectors below may need updating over time).
 */

function isYouTubeHost(host) {
  return host === 'youtube.com' || host === 'www.youtube.com';
}

// Hides ad UI that sits alongside the player/page — the parts that are
// safe to just remove, as opposed to the in-player video ad itself
// (which needs the polling loop below, not CSS, since removing the
// player element would break playback).
const YOUTUBE_AD_CSS = `
#masthead-ad,
ytd-ad-slot-renderer,
ytd-display-ad-renderer,
ytd-promoted-sparkles-web-renderer,
ytm-companion-ad-renderer,
yt-mealbar-promo-renderer,
#related #player-ads,
.ytp-ad-overlay-container,
.ytp-ad-text-overlay,
ytd-popup-container:has(a[href="/premium"]),
ytd-enforcement-message-view-model {
  display: none !important;
}
`;

// Runs in the page's own JS context (see tabManager.js's use of
// executeJavaScript). Polls the player for its built-in "an ad is
// showing" state and either clicks the existing skip button or seeks
// the ad to its own end — it never blocks or rewrites any network
// request, so regular video playback is unaffected.
const YOUTUBE_AD_SKIP_JS = `
(function () {
  if (window.__boldAdSkipActive) return;
  window.__boldAdSkipActive = true;

  function tick() {
    try {
      var player = document.querySelector('.html5-video-player');
      if (!player) return;

      var adShowing = player.classList.contains('ad-showing') ||
                      player.classList.contains('ad-interrupting');
      if (!adShowing) return;

      var skipButton = document.querySelector(
        '.ytp-ad-skip-button, .ytp-skip-ad-button, .ytp-ad-skip-button-modern'
      );
      if (skipButton) {
        skipButton.click();
        return;
      }

      // No skip button yet (unskippable, or skippable-but-not-yet) —
      // jump the ad to its own end so it finishes immediately instead
      // of waiting it out silently.
      var video = document.querySelector('video.html5-main-video') ||
                  document.querySelector('video');
      if (video && isFinite(video.duration) && video.duration > 0) {
        video.currentTime = video.duration;
        video.muted = true;
      }

      var overlayClose = document.querySelector('.ytp-ad-overlay-close-button');
      if (overlayClose) overlayClose.click();
    } catch (err) {
      // YouTube's markup changes over time — a selector miss should
      // never throw and break the page's own script execution.
    }
  }

  // Randomized interval, same spirit as the documented technique this
  // is modeled on: avoid a perfectly regular polling signature.
  setInterval(tick, 400 + Math.floor(Math.random() * 200));
})();
`;

module.exports = { isYouTubeHost, YOUTUBE_AD_CSS, YOUTUBE_AD_SKIP_JS };
