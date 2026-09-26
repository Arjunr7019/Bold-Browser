'use strict';

// Optional live diagnostic, signed out, in a fresh disposable browser profile.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { CompatibleEngine } = require('../src/main/adblock/compatibleEngine');
const { FilterListManager } = require('../src/main/adblock/filterListManager');
const { attachAdBlockToSession } = require('../src/main/adblock/sessionBridge');
const { registerYouTubeProtection } = require('../src/main/sitescripts/youtubeProtection');
const root = path.join(__dirname, '../build/adblock-smoke/live-' + Date.now());
app.setPath('userData', root);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const deadline = setTimeout(() => { console.error('Live check timed out'); app.exit(1); }, 50000);

app.whenReady().then(async () => {
  const ses = session.fromPartition('youtube-live-check');
  const adblock = new CompatibleEngine();
  const lists = new FilterListManager({ userDataDir: root, resourcesDir: path.join(__dirname, '../resources'),
    lists: [{ id: 'easylist' }, { id: 'easyprivacy' }] });
  adblock.loadFilterListText(lists.loadAvailableText());
  if (process.argv.includes('--disabled')) adblock.setEnabled(false);
  attachAdBlockToSession(ses, adblock);
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses,
    preload: path.join(__dirname, '../src/preload/tab-preload.js'),
    contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.setAudioMuted(true);
  registerYouTubeProtection(ipcMain, (sender) => sender === win.webContents
    ? { adblock, profile: { settings: { get: (_key, fallback) => fallback } } } : null);
  const url = process.argv.find((arg) => arg.startsWith('https://www.youtube.com/watch?')) ||
    'https://www.youtube.com/watch?v=dQw4w9WgXc';
  // YouTube can replace the initial navigation during theme/consent setup.
  await win.loadURL(url).catch((error) => { if (error.errno !== -3) throw error; });
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await win.webContents.executeJavaScript(`document.querySelector('.ytp-large-play-button')?.click();
    document.getElementById('movie_player')?.playVideo?.();`, true);
  await new Promise((resolve) => setTimeout(resolve, 20000));
  const result = await win.webContents.executeJavaScript(`(() => {
    const p = document.querySelector('#movie_player');
    const v = p?.querySelector('video');
    return { url: location.href, title: document.title,
      protection: Boolean(window.__boldYouTubeProtection?.enabled),
      stats: window.__boldYouTubeProtection?.stats,
      playerClass: p?.className, time: v?.currentTime, duration: v?.duration,
      paused: v?.paused, readyState: v?.readyState,
      errorText: document.querySelector('.ytp-error-content-wrap')?.innerText,
      hasConsent: Boolean(document.querySelector('ytd-consent-bump-v2-lightbox')),
      hasInitialAdSlots: Boolean(window.ytInitialPlayerResponse?.adSlots),
      playability: window.ytInitialPlayerResponse?.playabilityStatus?.status,
      playabilityReason: window.ytInitialPlayerResponse?.playabilityStatus?.reason,
    };
  })()`);
  result.networkBlocks = adblock.stats.totalBlocked;
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, process.argv.includes('--disabled') ? '../youtube-live-disabled.json' : '../youtube-live-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  clearTimeout(deadline);
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
