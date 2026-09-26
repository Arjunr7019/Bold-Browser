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
