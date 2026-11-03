'use strict';

const path = require('path');
const { session } = require('electron');
const { JsonStore, HistoryStore, BookmarkStore, PermissionStore, ExtensionStore } = require('./store');
const { ExtensionManager } = require('./extensions');

// Defaults for every setting exposed on the Settings page (Phase 17).
// Shared by both persistent and in-memory (incognito) profiles so the two
// settings objects always expose the same shape.
const DEFAULT_SETTINGS = {
  // Ad blocking
  adBlockEnabled: true,
  cosmeticFilteringEnabled: true,
  youtubeAdSkipEnabled: true, // experimental — see FILTERS.md
  // Privacy / Security
  httpsUpgrade: true,
  thirdPartyCookiesBlocked: true,
  javascriptEnabled: true,
  // Search / General
  searchEngineUrl: 'https://duckduckgo.com/?q=%s',
  homepage: 'https://example.com',
  startupBehavior: 'homepage', // 'homepage' | 'newtab' | 'continue'
  // Appearance
  theme: 'light',
  // Downloads
  downloadLocation: '', // '' = OS default (Electron app.getPath('downloads'))
  askWhereToSaveDownloads: false,
  // Advanced
  hardwareAcceleration: true,
};

// Safe before app readiness: loading settings must not create an Electron session.
function loadProfileSettings(profileDir) {
  return new JsonStore(path.join(profileDir, 'settings.json'), DEFAULT_SETTINGS);
}

/**
 * BrowserProfile wraps an Electron session partition plus the persisted
 * stores (settings, history, bookmarks) that go with it.
 *
 * Normal profile: partition "persist:default" -> cookies/cache/storage on
 * disk, plus JSON-backed history/bookmarks/settings under userData/.
 *
 * Incognito profile: a fresh, non-persistent partition (no "persist:"
 * prefix) created per private window and never written to disk. Its
 * history/bookmark stores are in-memory only and are discarded with the
 * window — nothing here is allowed to write into the normal profile's
 * files. That separation is enforced structurally: an incognito
 * BrowserProfile simply never receives a userDataDir.
 */
class BrowserProfile {
  constructor({ id, partition, persistent, userDataDir }) {
    this.id = id;
    this.persistent = persistent;
    this.ses = session.fromPartition(partition, { cache: true });

    if (persistent) {
      this.settings = loadProfileSettings(userDataDir);
      this.history = new HistoryStore(path.join(userDataDir, 'history.json'));
      this.bookmarks = new BookmarkStore(path.join(userDataDir, 'bookmarks.json'));
      this.permissions = new PermissionStore(path.join(userDataDir, 'permissions.json'));
      this.extensionsStore = new ExtensionStore(path.join(userDataDir, 'extensions.json'));
      this.extensions = new ExtensionManager(this.ses, this.extensionsStore);
    } else {
      // In-memory only, never touches disk, discarded on window close.
      this.settings = new (class {
        constructor() {
          this.data = { ...DEFAULT_SETTINGS };
        }
        get(k, fallback) {
          return k in this.data ? this.data[k] : fallback;
        }
        set(k, v) {
          this.data[k] = v;
        }
      })();
      this.history = { add() {}, all: () => [], clear() {} };
      this.bookmarks = { add() {}, remove() {}, all: () => [] };
      this.permissions = {
        _entries: {},
        get(origin, permission) {
          const e = this._entries[`${origin}|${permission}`];
          return e ? e.decision : null;
        },
        remember(origin, permission, decision) {
          this._entries[`${origin}|${permission}`] = { origin, permission, decision };
        },
        forget(origin, permission) {
          delete this._entries[`${origin}|${permission}`];
        },
        all() {
          return Object.values(this._entries);
        },
      };
      // Extensions are deliberately NOT available in Incognito: Electron
      // itself throws if you call loadExtension() on an in-memory
      // session ("Loading extensions into in-memory (non-persistent)
      // sessions is not supported"), so this isn't a missing feature to
      // add later — it's a hard Electron restriction. `null` here (not a
      // stub object) so callers must explicitly handle "no extensions in
      // this profile" rather than silently no-op against a fake API.
      this.extensionsStore = null;
      this.extensions = null;
    }
  }

  dispose() {
    // Normal windows share their profile; never clear it when one window closes.
    if (this.persistent) return Promise.resolve();
    if (this._disposePromise) return this._disposePromise;
    this.settings.data = { ...DEFAULT_SETTINGS };
    this.permissions._entries = {};
    this.ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    this.ses.setPermissionCheckHandler(() => false);
    this.ses.webRequest.onBeforeRequest(null);
    this._disposePromise = (async () => {
      // Clearing storage also stops service workers. Close connections and clear
      // cache afterwards, even if storage cleanup fails.
      const results = await Promise.allSettled([this.ses.clearStorageData()]);
      results.push(...await Promise.allSettled([this.ses.closeAllConnections(), this.ses.clearCache()]));
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Private session cleanup failed');
    })();
    return this._disposePromise;
  }
}

let normalProfileSingleton = null;

function getNormalProfile(userDataDir) {
  if (!normalProfileSingleton) {
    normalProfileSingleton = new BrowserProfile({
      id: 'default',
      partition: 'persist:default',
      persistent: true,
      userDataDir: path.join(userDataDir, 'profiles', 'default'),
    });
  }
  return normalProfileSingleton;
}

let incognitoCounter = 0;

function createIncognitoProfile() {
  incognitoCounter += 1;
  return new BrowserProfile({
    id: `incognito-${incognitoCounter}-${Date.now()}`,
    // No "persist:" prefix => Electron treats this as an in-memory,
    // non-persistent partition.
    partition: `incognito-${incognitoCounter}-${Date.now()}`,
    persistent: false,
  });
}

module.exports = { BrowserProfile, getNormalProfile, createIncognitoProfile, loadProfileSettings };
