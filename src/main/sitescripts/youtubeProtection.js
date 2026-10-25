'use strict';

const { isYouTubeHost, YOUTUBE_AD_CSS, YOUTUBE_AD_SKIP_JS } = require('./youtubeAdSkip');

function protectionForFrame(url, entry) {
  let target;
  try { target = new URL(url); } catch { return null; }
  if (!entry || !['http:', 'https:'].includes(target.protocol) || !isYouTubeHost(target.hostname)) return null;
  const enabled = entry.adblock.enabled && entry.adblock.isSiteEnabled(target.hostname) &&
    entry.profile.settings.get('youtubeAdSkipEnabled', true);
  return { enabled: Boolean(enabled), script: YOUTUBE_AD_SKIP_JS,
    css: entry.profile.settings.get('cosmeticFilteringEnabled', true) ? YOUTUBE_AD_CSS : '' };
}

function registerYouTubeProtection(ipcMain, findEntry) {
  ipcMain.on('youtube:getProtection', (event) => {
    // Only known browser tabs and their main frame; no caller-supplied URL.
    // Privileged preload injection must respect the contents' JS policy.
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        event.sender.getLastWebPreferences().javascript === false) {
      event.returnValue = null;
      return;
    }
    event.returnValue = protectionForFrame(event.senderFrame.url, findEntry(event.sender));
  });
}

module.exports = { protectionForFrame, registerYouTubeProtection };
