'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonemptyString = value => typeof value === 'string' && value.trim().length > 0;
const isTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isPageEntry = (entry, timestamp) => isRecord(entry) && isNonemptyString(entry.url) &&
  typeof entry.title === 'string' && isTimestamp(entry[timestamp]);
const isPermissionEntry = (key, entry) => isRecord(entry) && isNonemptyString(entry.origin) &&
  isNonemptyString(entry.permission) && key === `${entry.origin}|${entry.permission}` &&
  ['granted', 'denied'].includes(entry.decision) && isTimestamp(entry.decidedAt);
const isExtensionEntry = (key, entry) => isRecord(entry) && typeof entry.path === 'string' &&
  path.isAbsolute(entry.path) && key === entry.path && isNonemptyString(entry.id) &&
  typeof entry.name === 'string' && typeof entry.version === 'string' &&
  typeof entry.enabled === 'boolean' && isTimestamp(entry.addedAt) &&
  (entry.lastError === null || typeof entry.lastError === 'string');

function loadValidated(store, fallback, validate) {
  store._canSave = true;
  let raw;
  try {
    raw = fs.readFileSync(store.filePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      store._canSave = false;
      console.warn(`[profile] Cannot read ${store.filePath}; using an in-memory fallback.`);
    }
    return fallback;
  }
  try {
    const data = JSON.parse(raw);
    if (validate(data)) return data;
  } catch {
    // Invalid JSON and invalid schemas follow the same recovery path.
  }
  try {
    // Keep the original bytes before a later save replaces the damaged file.
    // Exclusive creation and a unique name also preserve earlier backups.
    fs.copyFileSync(store.filePath, `${store.filePath}.invalid-${randomUUID()}.json`, fs.constants.COPYFILE_EXCL);
  } catch {
    store._canSave = false;
    console.warn(`[profile] Cannot back up invalid ${store.filePath}; using an in-memory fallback.`);
  }
  return fallback;
}

function saveStore(store, data, space) {
  if (!store._canSave) return;
  fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
  const tmp = store.filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, space), 'utf8');
  fs.renameSync(tmp, store.filePath);
}

/**
 * Minimal persisted store for profile-scoped data: settings, bookmarks,
 * history. Deliberately simple (no external dependency) — swap for
 * something heavier later if needed. Each BrowserProfile gets its own
 * directory, so normal vs. future multi-profile data never collides.
 * Incognito profiles never construct one of these (see profile.js).
 */
class JsonStore {
  constructor(filePath, defaults, validateSetting) {
    this.filePath = filePath;
    this.data = { ...defaults };
    this._defaults = { ...defaults };
    this._validateSetting = validateSetting;
    this._load();
  }

  _validatedValue(key, value) {
    if (typeof key !== 'string' || !Object.hasOwn(this._defaults, key) ||
        typeof value !== typeof this._defaults[key]) throw new Error('Invalid setting key or type.');
    return this._validateSetting ? this._validateSetting(key, value) : value;
  }

  _load() {
    const loaded = loadValidated(this, {}, data => {
      if (!isRecord(data)) return false;
      try {
        for (const [key, value] of Object.entries(data)) this._validatedValue(key, value);
        return true;
      } catch { return false; }
    });
    for (const [key, value] of Object.entries(loaded)) this.data[key] = this._validatedValue(key, value);
  }

  save() {
    saveStore(this, this.data, 2);
  }

  get(key, fallback) {
    return Object.hasOwn(this.data, key) ? this.data[key] : fallback;
  }

  set(key, value) {
    const normalized = this._validatedValue(key, value);
    const previous = this.data[key];
    this.data[key] = normalized;
    try { this.save(); } catch (error) {
      this.data[key] = previous;
      throw error;
    }
    return normalized;
  }
}

function isSessionWindow(value) {
  return isRecord(value) && Array.isArray(value.tabs) &&
    Number.isInteger(value.activeIndex) && value.activeIndex >= 0 &&
    value.activeIndex < Math.max(1, value.tabs.length) &&
    value.tabs.every(tab => isRecord(tab) && isNonemptyString(tab.url) &&
      URL.canParse(tab.url) && new URL(tab.url).protocol !== 'javascript:' &&
      typeof tab.pinned === 'boolean' && typeof tab.muted === 'boolean');
}

class SessionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.windows = loadValidated(this, [], data => Array.isArray(data) && data.every(isSessionWindow));
  }

  save(windows) {
    this.windows = windows;
    saveStore(this, windows, 2);
  }
}

class HistoryStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = [];
    this._load();
  }

  _load() {
    this.entries = loadValidated(this, [], data => Array.isArray(data) &&
      data.every(entry => isPageEntry(entry, 'visitedAt')));
  }

  add(url, title) {
    this.entries.push({ url, title, visitedAt: new Date().toISOString() });
    if (this.entries.length > 5000) this.entries.shift(); // simple cap
    this._save();
  }

  all() {
    return this.entries;
  }

  clear() {
    this.entries = [];
    this._save();
  }

  _save() {
    saveStore(this, this.entries);
  }
}

class BookmarkStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.items = [];
    this._load();
  }

  _load() {
    this.items = loadValidated(this, [], data => Array.isArray(data) &&
      data.every(entry => isPageEntry(entry, 'addedAt')));
  }

  add(url, title) {
    if (this.items.some((b) => b.url === url)) return;
    this.items.push({ url, title, addedAt: new Date().toISOString() });
    this._save();
  }

  remove(url) {
    this.items = this.items.filter((b) => b.url !== url);
    this._save();
  }

  all() {
    return this.items;
  }

  _save() {
    saveStore(this, this.items);
  }
}

/**
 * Per-origin permission decisions (Phase 14). Key is `${origin}|${permission}`,
 * value is 'granted' | 'denied'. Only entries the user chose "Remember"
 * for are persisted — one-time decisions never reach this store.
 */
class PermissionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = {}; // key -> { origin, permission, decision, decidedAt }
    this._load();
  }

  _load() {
    this.entries = loadValidated(this, {}, data => isRecord(data) &&
      Object.entries(data).every(([key, entry]) => isPermissionEntry(key, entry)));
  }

  _key(origin, permission) {
    return `${origin}|${permission}`;
  }

  get(origin, permission) {
    const entry = this.entries[this._key(origin, permission)];
    return entry ? entry.decision : null; // 'granted' | 'denied' | null (ask)
  }

  remember(origin, permission, decision) {
    this.entries[this._key(origin, permission)] = {
      origin,
      permission,
      decision,
      decidedAt: new Date().toISOString(),
    };
    this._save();
  }

  forget(origin, permission) {
    delete this.entries[this._key(origin, permission)];
    this._save();
  }

  all() {
    return Object.values(this.entries);
  }

  _save() {
    saveStore(this, this.entries);
  }
}

/**
 * Persisted record of unpacked extensions the user has added (Extensions
 * feature — see EXTENSIONS.md). Keyed by absolute folder path, since
 * that's the one thing that stays stable across app restarts — Electron
 * assigns an extension ID at load time and does NOT remember it or the
 * extension itself between runs (loadExtension must be called fresh on
 * every launch; see src/main/extensions.js), so `path` is the durable
 * identity and `id` is just the last-known value from when it loaded
 * successfully.
 */
class ExtensionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = {}; // path -> { path, id, name, version, enabled, addedAt, lastError }
    this._load();
  }

  _load() {
    this.entries = loadValidated(this, {}, data => isRecord(data) &&
      Object.entries(data).every(([key, entry]) => isExtensionEntry(key, entry)));
  }

  add(entry) {
    this.entries[entry.path] = {
      addedAt: new Date().toISOString(),
      enabled: true,
      lastError: null,
      ...entry,
    };
    this._save();
  }

  get(extensionPath) {
    return this.entries[extensionPath] || null;
  }

  all() {
    return Object.values(this.entries);
  }

  remove(extensionPath) {
    delete this.entries[extensionPath];
    this._save();
  }

  setEnabled(extensionPath, enabled) {
    if (this.entries[extensionPath]) {
      this.entries[extensionPath].enabled = enabled;
      this._save();
    }
  }

  /** Called after a successful loadExtension() — refreshes the
   * id/name/version we got back and clears any previous error. */
  recordLoaded(extensionPath, { id, name, version }) {
    const entry = this.entries[extensionPath];
    if (!entry) return;
    entry.id = id;
    if (name) entry.name = name;
    if (version) entry.version = version;
    entry.lastError = null;
    this._save();
  }

  setLastError(extensionPath, message) {
    if (this.entries[extensionPath]) {
      this.entries[extensionPath].lastError = message;
      this._save();
    }
  }

  _save() {
    saveStore(this, this.entries);
  }
}

module.exports = { JsonStore, SessionStore, HistoryStore, BookmarkStore, PermissionStore, ExtensionStore };
