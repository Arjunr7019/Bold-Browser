'use strict';

const fs = require('fs');
const path = require('path');

/**
 * ExtensionManager wraps Electron's actual, documented extension-loading
 * API for ONE profile's persistent session. See EXTENSIONS.md for the
 * full picture of what this does and doesn't do — the short version:
 *
 * - Electron only loads UNPACKED extensions (a folder containing
 *   manifest.json). There is no Chrome Web Store integration — per
 *   Electron's own docs, that's a deliberate non-goal of the project,
 *   not a gap in this implementation.
 * - Electron does NOT remember loaded extensions across app restarts —
 *   `loadExtension()` must be called again on every launch. This class
 *   persists the list of extension folder paths itself (ExtensionStore
 *   in store.js) and reloads each enabled one when the profile's
 *   session is set up (see main.js).
 * - Only PERSISTENT sessions support extensions — attempting to load one
 *   into an in-memory (Incognito) session throws. This class is only
 *   ever constructed for the normal profile (see profile.js); Incognito
 *   windows simply don't get one.
 * - Electron's extension API moved from a flat `session.loadExtension()`
 *   to a namespaced `session.extensions.loadExtension()` at some point
 *   in its version history. Both forms are tried (see `_api()`) since
 *   this project's environment has no way to pin down which one a given
 *   installed Electron version expects.
 */
class ExtensionManager {
  constructor(ses, store) {
    this.ses = ses;
    this.store = store;
    this._loadPromise = null;
  }

  /** Electron's session-level extensions API, whichever form this
   * Electron version exposes. */
  _api() {
    return this.ses.extensions || this.ses;
  }

  /** Loads every entry the store has marked enabled. Safe to call more
   * than once (e.g. if multiple windows share the normal profile) — only
   * actually loads extensions the first time. Every caller waits for the
   * same completion, including callers arriving while loading is underway. */
  loadPersisted() {
    if (!this._loadPromise) this._loadPromise = this._loadPersisted();
    return this._loadPromise;
  }

  async _loadPersisted() {
    for (const entry of this.store.all()) {
      if (!entry.enabled) continue;
      try {
        await this._load(entry);
      } catch (err) {
        console.error(`[extensions] failed to load "${entry.path}":`, err.message);
        this.store.setLastError(entry.path, err.message);
      }
    }
  }

  async _load(entry) {
    const loaded = await this._api().loadExtension(entry.path, { allowFileAccess: true });
    this.store.recordLoaded(entry.path, {
      id: loaded.id,
      name: loaded.name,
      version: loaded.version,
    });
    return loaded;
  }

  /** Loads a brand-new unpacked extension folder (from the native folder
   * picker — see main.js's extensions:addUnpacked handler) and remembers
   * it for future launches. Throws with a message suitable to show the
   * user directly if the folder doesn't look like an extension or
   * Electron rejects it. */
  async addUnpacked(folderPath) {
    const manifestPath = path.join(folderPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        'No manifest.json found in that folder. Pick the folder that directly contains it — ' +
          'the one you\'d get from unzipping a .crx or from Chrome\'s own Extensions folder on disk (see EXTENSIONS.md).'
      );
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new Error('manifest.json in that folder is not valid JSON: ' + err.message);
    }

    const loaded = await this._api().loadExtension(folderPath, { allowFileAccess: true });
    this.store.add({
      path: folderPath,
      id: loaded.id,
      name: loaded.name || manifest.name || 'Unnamed extension',
      version: loaded.version || manifest.version || '',
      enabled: true,
    });
    return loaded;
  }

  async setEnabled(extensionPath, enabled) {
    const entry = this.store.get(extensionPath);
    if (!entry) return null;

    if (enabled) {
      const loaded = await this._load(entry);
      this.store.setEnabled(extensionPath, true);
      return loaded;
    }

    if (entry.id) {
      try {
        this._api().removeExtension(entry.id);
      } catch {
        // Already unloaded, or never successfully loaded — fine either way.
      }
    }
    this.store.setEnabled(extensionPath, false);
    return null;
  }

  async remove(extensionPath) {
    const entry = this.store.get(extensionPath);
    if (entry && entry.id) {
      try {
        this._api().removeExtension(entry.id);
      } catch {
        // Fine — it may not have been currently loaded.
      }
    }
    this.store.remove(extensionPath);
  }

  /** Merges the store's persisted metadata with live state from Electron
   * (a currently-loaded extension may have more current name/version/
   * manifest info than what was last recorded). */
  list() {
    const api = this._api();
    const live = api.getAllExtensions ? api.getAllExtensions() : [];
    const liveById = new Map(live.map((e) => [e.id, e]));

    return this.store.all().map((entry) => {
      const liveEntry = entry.id ? liveById.get(entry.id) : null;
      return {
        path: entry.path,
        id: entry.id || null,
        name: liveEntry ? liveEntry.name : entry.name,
        version: liveEntry ? liveEntry.version : entry.version,
        enabled: entry.enabled,
        running: Boolean(liveEntry),
        lastError: entry.lastError || null,
        popupUrl: liveEntry ? popupUrlFor(liveEntry) : null,
        iconUrl: liveEntry ? iconUrlFor(liveEntry) : null,
      };
    });
  }

  getLoadedById(id) {
    const api = this._api();
    return api.getExtension ? api.getExtension(id) : null;
  }
}

/** Reads action.default_popup / browser_action.default_popup (MV3/MV2)
 * from a loaded extension's manifest and builds the chrome-extension://
 * URL to load it from — or null if the extension declares no popup. */
function popupUrlFor(loadedExtension) {
  const manifest = loadedExtension.manifest || {};
  const popupPath =
    (manifest.action && manifest.action.default_popup) ||
    (manifest.browser_action && manifest.browser_action.default_popup);
  if (!popupPath) return null;
  return `chrome-extension://${loadedExtension.id}/${popupPath}`;
}

/** Picks a reasonably-sized icon from the manifest's icons map (or
 * action/browser_action default_icon) for toolbar display. */
function iconUrlFor(loadedExtension) {
  const manifest = loadedExtension.manifest || {};
  const icons = manifest.icons || {};
  const actionIcon =
    (manifest.action && manifest.action.default_icon) ||
    (manifest.browser_action && manifest.browser_action.default_icon);

  let iconPath = null;
  if (typeof actionIcon === 'string') {
    iconPath = actionIcon;
  } else if (actionIcon && typeof actionIcon === 'object') {
    iconPath = actionIcon['32'] || actionIcon['48'] || actionIcon['16'] || Object.values(actionIcon)[0];
  }
  if (!iconPath) {
    iconPath = icons['32'] || icons['48'] || icons['16'] || Object.values(icons)[0];
  }
  if (!iconPath) return null;
  return `chrome-extension://${loadedExtension.id}/${iconPath}`;
}

module.exports = { ExtensionManager, popupUrlFor, iconUrlFor };
