'use strict';

const path = require('path');

// Shared by persistent and private profiles, IPC validation and navigation.
const DEFAULT_SETTINGS = Object.freeze({
  adBlockEnabled: true,
  cosmeticFilteringEnabled: true,
  youtubeAdSkipEnabled: true,
  httpsUpgrade: true,
  thirdPartyCookiesBlocked: true,
  javascriptEnabled: true,
  searchEngineUrl: 'https://duckduckgo.com/?q=%s',
  homepage: 'https://example.com',
  startupBehavior: 'homepage',
  theme: 'light',
  downloadLocation: '', // Empty means the OS downloads folder.
  askWhereToSaveDownloads: false,
  hardwareAcceleration: true,
});

function webUrl(value, message) {
  if (!/^https?:\/\/[^/?#]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(message);
  }
  let url;
  try { url = new URL(value); } catch { throw new Error(message); }
  if (!url.hostname || url.username || url.password) throw new Error(message);
  return url;
}

function normalizeHomepage(value) {
  const message = 'Enter a valid homepage, such as example.com or https://example.com. Use HTTP, HTTPS, about:blank or a built-in bold:// page.';
  if (typeof value !== 'string') throw new Error(message);
  let input = value.trim();
  if (!input || /[\s\\\u0000-\u001f\u007f]/u.test(input)) throw new Error(message);
  if (input === 'about:blank') return input;
  if (/^bold:\/\//i.test(input)) {
    let url;
    try { url = new URL(input); } catch { throw new Error(message); }
    if (!['settings', 'about', 'extensions'].includes(url.hostname) ||
        url.username || url.password || url.port || !['', '/'].includes(url.pathname)) {
      throw new Error(message);
    }
    return url.href;
  }
  // Match the address bar's scheme choice for local addresses and domains.
  if (/^localhost(?=[:/?#]|$)/i.test(input)) input = 'http://' + input;
  else if (!/^[a-z][a-z0-9+.\-]*:/i.test(input) || /^[^/:]+\.\w+:\d+(?:[/?#]|$)/u.test(input)) {
    const host = input.split(/[/?#]/u)[0];
    if (!host.includes('.') && !/^\[[\da-f:]+\](?::\d+)?$/i.test(host)) throw new Error(message);
    input = 'https://' + input;
  }
  return webUrl(input, message).href;
}

function normalizeSearchEngine(value) {
  const message = 'Enter an HTTP or HTTPS search URL containing %s in the path, query or fragment, for example https://duckduckgo.com/?q=%s.';
  if (typeof value !== 'string') throw new Error(message);
  const template = value.trim();
  if (!template.includes('%s')) throw new Error(message);
  webUrl(template.replaceAll('%s', 'bold-search-query'), message);
  // Queries must not change the destination host or credentials.
  const authority = template.match(/^https?:\/\/([^/?#]+)/i)[1];
  if (authority.includes('%s')) {
    throw new Error(message);
  }
  return template;
}

function validateSetting(key, value) {
  if (typeof key !== 'string' || !Object.hasOwn(DEFAULT_SETTINGS, key)) {
    throw new Error('Unknown setting. Choose a setting available on the Settings page.');
  }
  if (typeof value !== typeof DEFAULT_SETTINGS[key]) {
    throw new Error(`${key} must be a ${typeof DEFAULT_SETTINGS[key]}.`);
  }
  switch (key) {
    case 'homepage': return normalizeHomepage(value);
    case 'searchEngineUrl': return normalizeSearchEngine(value);
    case 'startupBehavior':
      if (!['homepage', 'newtab', 'continue'].includes(value)) {
        throw new Error('Choose a startup option: homepage, new tab or continue where you left off.');
      }
      break;
    case 'theme':
      if (!['light', 'dark'].includes(value)) throw new Error('Choose the Light or Dark theme.');
      break;
    case 'downloadLocation':
      if (value !== '' && (!path.isAbsolute(value) || /[\u0000-\u001f\u007f]/u.test(value))) {
        throw new Error('Enter an absolute download folder path, or leave it empty to use the default folder.');
      }
      break;
  }
  return value;
}

function settingOrDefault(key, value) {
  try { return validateSetting(key, value); } catch { return DEFAULT_SETTINGS[key]; }
}

module.exports = { DEFAULT_SETTINGS, validateSetting, settingOrDefault };
