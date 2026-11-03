'use strict';

// Preload for actual web-content tabs (the WebContentsView showing the
// visited page). Deliberately exposes NO native/Electron API to page
// content — contextIsolation + sandbox are on, and no contextBridge
// calls happen here. This is the enforcement point for "never expose
// unrestricted native filesystem/process APIs to arbitrary website
// JavaScript" (see the CEF sibling project's threat model, same rule).
//
// If a future milestone needs to pass anything from tab content into the
// browser process, add an explicit, narrow contextBridge.exposeInMainWorld
// call here with a minimal validated surface — never a generic passthrough.

// Read the document's own canvas color without changing its styles or exposing
// IPC to page scripts. Preloads also run when website JavaScript is disabled.
if (window.top === window && ['http:', 'https:'].includes(location.protocol)) {
  const { ipcRenderer } = require('electron');
  const websiteScriptsDisabled = process.argv.includes('--bold-website-javascript-disabled');
  let previous = '';
  let scheduled = false;
  let context;
  function opaqueColor(value) {
    if (!context) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      context = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!context) return null;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
    return alpha === 255 ? '#' + [r, g, b].map(channel => channel.toString(16).padStart(2, '0')).join('') : null;
  }
  function reportBackground() {
    if (!document.documentElement || !document.body) return;
    const root = getComputedStyle(document.documentElement);
    const body = getComputedStyle(document.body);
    const schemes = root.colorScheme.split(/\s+/);
    const darkCanvas = schemes.includes('dark') &&
      (!schemes.includes('light') || matchMedia('(prefers-color-scheme: dark)').matches);
    // A body background propagates to the canvas only when the root has no
    // background of its own; translucent/image roots retain the normal base.
    const bodyCanvas = root.backgroundColor === 'rgba(0, 0, 0, 0)' && root.backgroundImage === 'none';
    const authoredColor = opaqueColor(root.backgroundColor) || (bodyCanvas ? opaqueColor(body.backgroundColor) : null);
    // DOMContentLoaded can precede async theme scripts and styles. A transparent
    // document at that point is not evidence of a white page: keep the native
    // loading/history color until the page supplies a color or finishes loading.
    // Disabled-script pages cannot run theme initialization or timer callbacks.
    if (!authoredColor && !websiteScriptsDisabled && document.readyState !== 'complete') return;
    const color = authoredColor || (darkCanvas ? '#121212' : '#ffffff');
    const key = location.href + color;
    if (key === previous) return;
    previous = key;
    ipcRenderer.send('page:background', { url: location.href, color });
  }
  function scheduleBackground() {
    // Chromium suppresses timer callbacks with website JavaScript disabled.
    // There are no page theme handlers to wait for in that immutable mode.
    if (websiteScriptsDisabled) { reportBackground(); return; }
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; reportBackground(); }, 0);
  }
  function watchBackground() {
    const observer = new MutationObserver(() => {
      if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['style', 'class', 'bgcolor'] });
      scheduleBackground();
    });
    observer.observe(document.documentElement, { attributes: true, childList: true, attributeFilter: ['style', 'class', 'bgcolor'] });
    if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['style', 'class', 'bgcolor'] });
    if (document.head) observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    // Let the page's DOMContentLoaded theme handlers run before reading its
    // first color, rather than briefly reporting an unstyled white fallback.
    scheduleBackground();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchBackground, { once: true });
  else watchBackground();
  window.addEventListener('pageshow', scheduleBackground);
  window.addEventListener('pagehide', reportBackground);
  window.addEventListener('load', scheduleBackground, true);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', scheduleBackground);
}

// Sandboxed, isolated preload: fetch only the fixed YouTube protection script.
// No Electron/IPC capability is exposed to the page. A synchronous settings
// check and webFrame execution install hooks before the first inline script.
{
  const { ipcRenderer, webFrame } = require('electron');
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(location.hostname)) {
    let cssKey = null;
    function refreshYouTubeProtection() {
      try {
        const config = ipcRenderer.sendSync('youtube:getProtection');
        if (cssKey) { webFrame.removeInsertedCSS(cssKey); cssKey = null; }
        if (config?.enabled) {
          webFrame.executeJavaScript(config.script).catch((error) => console.warn('[BoldAdSkip]', error.message));
          if (config.css) cssKey = webFrame.insertCSS(config.css, { cssOrigin: 'user' });
        } else {
          webFrame.executeJavaScript('window.__boldYouTubeProtection?.setEnabled(false);').catch(() => {});
        }
      } catch (error) { console.warn('[BoldAdSkip] preload:', error.message); }
    }
    ipcRenderer.on('youtube:refreshProtection', refreshYouTubeProtection);
    refreshYouTubeProtection();
  }
}

// Install Facebook response filtering before the first inline script. The
// bundled script receives no Electron APIs or caller-supplied code/URLs.
{
  const { ipcRenderer, webFrame } = require('electron');
  if (['facebook.com', 'www.facebook.com', 'web.facebook.com', 'm.facebook.com'].includes(location.hostname)) {
    function refreshFacebookProtection() {
      try {
        const config = ipcRenderer.sendSync('facebook:getProtection');
        const script = config?.enabled ? config.script : 'window.__boldFacebookAdSkip?.setEnabled(false);';
        webFrame.executeJavaScript(script).catch(() => {});
      } catch (error) { console.warn('[BoldFacebook]', error.message); }
    }
    ipcRenderer.on('facebook:refreshProtection', refreshFacebookProtection);
    refreshFacebookProtection();
  }
}
