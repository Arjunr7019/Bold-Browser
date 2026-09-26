'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Minimal persisted store for profile-scoped data: settings, bookmarks,
 * history. Deliberately simple (no external dependency) — swap for
 * something heavier later if needed. Each BrowserProfile gets its own
 * directory, so normal vs. future multi-profile data never collides.
 * Incognito profiles never construct one of these (see profile.js).
 */
class JsonStore {
  constructor(filePath, defaults) {
    this.filePath = filePath;
    this.data = { ...defaults };
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      this.data = { ...this.data, ...JSON.parse(raw) };
    } catch {
      // No file yet, or corrupt — start from defaults rather than crash.
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath); // atomic replace, same pattern as filter lists
  }

  get(key, fallback) {
    return key in this.data ? this.data[key] : fallback;
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }
}

class HistoryStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = [];
    this._load();
  }

  _load() {
    try {
      this.entries = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      this.entries = [];
    }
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
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.entries), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}

class BookmarkStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.items = [];
    this._load();
  }

  _load() {
    try {
      this.items = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      this.items = [];
    }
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
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.items), 'utf8');
    fs.renameSync(tmp, this.filePath);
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
    try {
      this.entries = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      this.entries = {};
    }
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
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.entries), 'utf8');
    fs.renameSync(tmp, this.filePath);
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
    try {
      this.entries = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      this.entries = {};
    }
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
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.entries), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}

module.exports = { JsonStore, HistoryStore, BookmarkStore, PermissionStore, ExtensionStore };
