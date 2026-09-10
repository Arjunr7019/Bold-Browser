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

module.exports = { JsonStore, HistoryStore, BookmarkStore, PermissionStore };
