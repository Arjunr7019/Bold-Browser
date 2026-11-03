'use strict';

function isFacebookUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) &&
      ['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com'].includes(url.hostname);
  } catch { return false; }
}

// Runs only in a dedicated isolated world. It neither patches Facebook's APIs
// nor exposes Electron or a control object to website scripts.
function installFacebookAdFilter(enabled) {
  if (!['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com'].includes(location.hostname)) return;
  if (globalThis.__boldFacebookAdFilter) {
    globalThis.__boldFacebookAdFilter.setEnabled(enabled);
    return;
  }
  const cards = '[role="article"], [aria-posinset], [id^="hyperfeed_story_id_"]';
  const sponsoredLabels = new Set(['sponsored', 'gesponsert', 'sponsorisé', 'patrocinado', 'sponsorizzato', 'प्रायोजित']);
  const hidden = new Map();
  let observer = null;
  let timer = null;
  let protectionEnabled = Boolean(enabled);
  function restore(element, previous) {
    if (element.style.getPropertyValue('display') === 'none' && element.style.getPropertyPriority('display') === 'important') {
      if (previous.value) element.style.setProperty('display', previous.value, previous.priority);
      else element.style.removeProperty('display');
    }
  }
  function adLink(link) {
    try {
      const url = new URL(link.getAttribute('href'), location.href);
      return ['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com'].includes(url.hostname) &&
        (/^\/ads\/about(?:\/|$)/.test(url.pathname) || url.pathname === '/ad.php');
    } catch { return false; }
  }
  function scan() {
    timer = null;
    const ads = new Set();
    for (const marker of document.querySelectorAll('a[href], a[aria-label], span[aria-label], svg[aria-label], svg[aria-labelledby], a[aria-labelledby], [role="link"][aria-label]')) {
      // Text in a post or comment about advertising is ordinary content.
      if (marker.closest('[data-ad-preview="message"], [data-ad-comet-preview="message"], [role="comment"]')) continue;
      const labelledBy = (marker.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map(id => document.getElementById(id)?.textContent || '').join(' ');
      const label = (marker.getAttribute('aria-label') || labelledBy.trim() || marker.textContent || '')
        .replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (adLink(marker) || sponsoredLabels.has(label)) {
        const card = marker.closest(cards);
        if (card) ads.add(card);
      }
      if (marker.closest('[role="complementary"]') &&
          (/^rhcad\d*$/.test(marker.getAttribute('target') || '') ||
            (marker.hasAttribute('attributionsrc') && marker.getAttribute('rel')?.includes('nofollow')))) {
        ads.add(marker);
      }
    }
    // Facebook reuses feed elements: an organic replacement must become visible.
    for (const [element, previous] of hidden) {
      if (!ads.has(element)) { restore(element, previous); hidden.delete(element); }
    }
    for (const element of ads) {
      if (!hidden.has(element)) hidden.set(element, {
        value: element.style.getPropertyValue('display'), priority: element.style.getPropertyPriority('display'),
      });
      element.style.setProperty('display', 'none', 'important');
    }
  }
  function schedule() {
    if (timer === null) timer = setTimeout(scan, 100);
  }
  function setEnabled(value) {
    protectionEnabled = Boolean(value);
    observer?.disconnect();
    clearTimeout(timer);
    timer = null;
    if (!value) {
      for (const [element, previous] of hidden) restore(element, previous);
      hidden.clear();
      return;
    }
    scan();
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['aria-label', 'href', 'role', 'target', 'rel', 'attributionsrc'] });
  }
  globalThis.__boldFacebookAdFilter = { setEnabled };
  window.addEventListener('pagehide', () => { observer?.disconnect(); clearTimeout(timer); timer = null; });
  window.addEventListener('pageshow', () => setEnabled(protectionEnabled));
  setEnabled(enabled);
}

function facebookFilterScript(enabled) {
  return `(${installFacebookAdFilter.toString()})(${Boolean(enabled)});`;
}

module.exports = { isFacebookUrl, facebookFilterScript };
