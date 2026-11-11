'use strict';

const path = require('path');
const { WebContentsView } = require('electron');
const braveEngine = require('./adblock/braveEngine');
const { internalPageBackground } = require('./internalPages');
const { settingOrDefault } = require('./settings');
const { buildPageContextMenu, runPageAction } = require('./pageContextMenu');
const { isFacebookUrl, facebookFilterScript } = require('./sitescripts/facebookAdFilter');

const TOOLBAR_HEIGHT = 76; // px reserved at the top of the window for chrome (renderer/index.html)
const TAB_PRELOAD = path.join(__dirname, '..', 'preload', 'tab-preload.js');
const INTERNAL_PRELOAD = path.join(__dirname, '..', 'preload', 'internal-preload.js');

// Default URL for a freshly created tab that wasn't given an explicit
// destination (the "+" button, Ctrl+T, a new-tab IPC call with no url).
// This is deliberately separate from the "homepage" Settings value,
// which controls the *first* tab on app startup and stays
// user-configurable there — see main.js's createWindow.
const DEFAULT_NEW_TAB_URL = 'https://www.google.com/';

function isBoldUrl(url) {
  // Match Chromium's protocol handling, including mixed-case schemes and
  // surrounding whitespace, before choosing a preload or crossing view types.
  try {
    return typeof url === 'string' && new URL(url).protocol === 'bold:';
  } catch {
    return false;
  }
}

function loadingBackground(url, theme) {
  if (isBoldUrl(url)) return internalPageBackground(theme);
  // Data/file documents (including the built-in load-error page) keep the
  // standard readable canvas; their preload does not report website colors.
  if (/^(data|file):/i.test(url)) return '#ffffff';
  return theme === 'dark' ? '#1e1f22' : '#ffffff';
}

function backgroundKey(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

/**
 * TabManager = state (per spec's model/view separation: TabManager holds
 * state, BrowserView/WebContentsView is the Chromium view, the toolbar in
 * renderer/ is controls). One TabManager per BrowserWindow.
 */
class TabManager {
  /**
   * @param {object} cosmetic - { engine: CosmeticFilterEngine, isEnabledForHost(host): boolean }
   *   Passed in from main.js so the pure cosmetic engine stays decoupled
   *   from Electron view-management code — this class is the only place
   *   that actually calls webContents.insertCSS.
   * @param {{ get: () => object|null }} [brave] - getter returning the
   *   current Brave adblock-rust Engine for this profile, or null if
   *   unavailable/not built. See adblock/braveEngine.js.
   */
  constructor(win, profile, { onTabUpdate, onBeforeInput, cosmetic, brave }) {
    this.win = win;
    this.profile = profile;
    this.onTabUpdate = onTabUpdate;
    this.onBeforeInput = onBeforeInput || null;
    this.cosmetic = cosmetic || null;
    this.brave = brave || null;
    this.tabs = new Map(); // id -> { id, view, url, title, loading, pinned, muted, favicon }
    this.order = []; // tab ids in display order
    this.activeId = null;
    this._nextId = 1;
    this._closedStack = []; // for reopen-closed-tab
    this._disposed = false;
    // Native child views paint above the toolbar's HTML, regardless of CSS z-index.
    this._chromePanelBottom = 0;

    // Which tab (if any) currently has an element in HTML5 fullscreen
    // (e.g. a YouTube video's fullscreen button) — see _wireEvents'
    // enter-html-full-screen/leave-html-full-screen handlers and
    // _layoutActiveView below. Only one tab can be in this state at a
    // time in practice (only the active tab is visible/interactive).
    this._htmlFullscreenTabId = null;

    this._onResize = () => this._layoutActiveView();
    this.win.on('resize', this._onResize);

    // Safety net: if the OS-level window somehow leaves fullscreen
    // without the page's own fullscreen-exit event having fired first
    // (e.g. an external window-manager action), don't leave the tab
    // layout stuck thinking it's still fullscreen.
    this._onLeaveFullScreen = () => {
      if (this._htmlFullscreenTabId !== null) {
        this._htmlFullscreenTabId = null;
        this._layoutActiveView();
      }
    };
    this.win.on('leave-full-screen', this._onLeaveFullScreen);
    this._onWindowClosed = () => this.dispose();
    this.win.once('closed', this._onWindowClosed);
  }

  _newId() {
    return `t${this._nextId++}`;
  }

  _createView(url) {
    const internal = isBoldUrl(url);
    const javascript = internal || this.profile.settings.get('javascriptEnabled', true) !== false;
    const view = new WebContentsView({
      webPreferences: {
        session: this.profile.ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Immutable for this contents' lifetime. Existing website tabs
        // keep their policy until closed/reopened. Internal browser UI
        // always needs scripts, including Settings to turn them back on.
        javascript,
        additionalArguments: javascript ? [] : ['--bold-website-javascript-disabled'],
        preload: internal ? INTERNAL_PRELOAD : TAB_PRELOAD,
      },
    });
    const theme = this.profile.settings.get('theme', 'light');
    // Every new view starts with a themed blank canvas, including website tabs
    // whose first response may take seconds to arrive.
    view.setBackgroundColor(loadingBackground(url, theme));
    return view;
  }

  createTab(url = DEFAULT_NEW_TAB_URL, { pinned = false, activate = true } = {}) {
    if (this._disposed) return null;
    const id = this._newId();
    const view = this._createView(url);

    const tab = {
      id,
      view,
      url,
      sessionUrl: url, // Keep the destination when a generated error page is shown.
      title: url,
      loading: true,
      pinned,
      muted: false,
      favicon: null,
      private: !this.profile.persistent,
      _internalView: isBoldUrl(url),
    };

    this._wireEvents(tab);
    this.tabs.set(id, tab);
    this.order.push(id);
    view.webContents.loadURL(url);

    if (activate) this.activateTab(id);
    this._emit();
    return tab;
  }

  _wireEvents(tab) {
    const wc = tab.view.webContents;
    // Native history can revisit older error documents. Keep their destinations
    // for this view's lifetime, while tracking which error is currently shown.
    const errorPages = new Map();
    tab._errorPageUrl = null;
    tab._cosmeticCSS = { generation: 0, keys: new Set(), pending: new Set() };
    // History can alternate between dark search results and light websites.
    const pageBackgrounds = new Map();
    let backgroundTarget = backgroundKey(tab.url);
    const applyBackground = url => {
      backgroundTarget = backgroundKey(url);
      const color = pageBackgrounds.get(backgroundTarget) || loadingBackground(url, this.profile.settings.get('theme', 'light'));
      tab.view.setBackgroundColor(color);
    };
    tab._listeners = [];
    const on = (event, listener) => {
      tab._listeners.push([event, listener]);
      wc.on(event, listener);
    };

    // Every view, including internal/website replacements, shares its
    // window's shortcuts. Disposal removes this listener with the others.
    if (this.onBeforeInput) on('before-input-event', this.onBeforeInput);

    on('context-menu', (_event, params) => {
      if (this.win.isDestroyed() || wc.isDestroyed()) return;
      buildPageContextMenu(this, tab, wc, params).popup({ window: this.win });
    });

    on('ipc-message', (event, channel, message) => {
      if (channel !== 'page:background' || event.senderFrame !== wc.mainFrame ||
        !message || typeof message.url !== 'string' || typeof message.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(message.color)) return;
      const key = backgroundKey(message.url);
      if (!key || key !== backgroundKey(event.senderFrame.url)) return;
      pageBackgrounds.delete(key);
      pageBackgrounds.set(key, message.color);
      if (pageBackgrounds.size > 100) pageBackgrounds.delete(pageBackgrounds.keys().next().value);
      // An outgoing pagehide report can update history without repainting the
      // incoming destination's loading canvas.
      if (key === backgroundTarget) tab.view.setBackgroundColor(message.color);
    });

    on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      // Reused views start with the destination's remembered color, or the app
      // theme until that document reports its own background.
      applyBackground(details.url);
    });

    on('did-start-loading', () => {
      tab.loading = true;
      this._emit();
    });
    on('did-stop-loading', () => {
      tab.loading = false;
      const documentUrl = wc.getURL();
      if (!tab._errorPageUrl) tab.url = documentUrl;
      // Load completion must not whiten a dark page. Stopped loads restore
      // the committed document's color, rather than the cancelled destination.
      if (documentUrl && documentUrl !== 'about:blank') applyBackground(documentUrl);
      if (!tab._errorPageUrl && this.profile.persistent && !isBoldUrl(tab.url)) {
        this.profile.history.add(tab.url, tab.title);
      }
      this._emit();
    });
    on('page-title-updated', (_e, title) => {
      tab.title = title;
      this._emit();
    });
    on('page-favicon-updated', (_e, favicons) => {
      tab.favicon = favicons && favicons[0] ? favicons[0] : null;
      this._emit();
    });
    on('did-navigate', (_e, url) => {
      // Styles belong to the committed document. Same-document navigation
      // keeps them, while a new document invalidates even pending insertions.
      tab._cosmeticCSS.generation++;
      tab._cosmeticCSS.keys.clear();
      applyBackground(url); // Includes the final URL after server redirects.
      tab._errorPageUrl = errorPages.has(url) ? url : null;
      tab.url = errorPages.get(url) || url;
      tab.sessionUrl = tab.url;
      this._emit();
    });
    on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame === false) return;
      tab.url = errorPages.get(url) || url;
      tab.sessionUrl = tab.url;
      this._emit();
    });
    on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (errorCode === -3) return; // ERR_ABORTED — usually a cancelled/expected nav
      if (!isMainFrame) return;
      if (errorPages.has(validatedURL)) return; // Do not recursively replace a failed error document.
      tab.loading = false;
      const destination = validatedURL || tab.sessionUrl;
      const html = errorPageHtml(destination, errorDescription, errorCode);
      tab.url = destination;
      tab.sessionUrl = destination;
      tab._errorPageUrl = 'data:text/html,' + encodeURIComponent(html);
      errorPages.set(tab._errorPageUrl, destination);
      wc.loadURL(tab._errorPageUrl);
      this._emit();
    });

    // HTML5 Fullscreen API (a page's own "fullscreen" button — e.g.
    // YouTube's player control, not our own tabstrip/toolbar). Electron
    // fires these per-webContents based on the page's actual DOM
    // fullscreen state, regardless of how it was triggered (button
    // click, Esc key, script call) — so this one pair of listeners
    // covers every exit path, not just the button.
    //
    // Our tab content is a WebContentsView manually positioned below the
    // toolbar (see _layoutActiveView) rather than the window's own
    // top-level content, so — unlike a plain single-webContents Electron
    // app — nothing makes the toolbar/tab strip hide automatically when
    // a page goes fullscreen. That's what was missing: this is the fix.
    on('enter-html-full-screen', () => {
      this._htmlFullscreenTabId = tab.id;
      if (!this.win.isFullScreen()) this.win.setFullScreen(true);
      this._layoutActiveView();
    });
    on('leave-html-full-screen', () => {
      if (this._htmlFullscreenTabId === tab.id) {
        this._htmlFullscreenTabId = null;
      }
      if (this.win.isFullScreen()) this.win.setFullScreen(false);
      this._layoutActiveView();
    });

    // Cosmetic filtering (Phase 8): applied at dom-ready, isolated from
    // network blocking. CSS-only injection — never script — see
    // adblock/cosmeticEngine.js.
    on('dom-ready', () => {
      this._applyCosmeticFilters(tab);
      this._applyBraveEngineCosmetics(tab);
      this.applyFacebookFiltering(tab);
    });

    // Only main-process createTab/navigate calls may enter bold://.
    // loadURL does not emit will-navigate, so no reusable permission flag
    // is needed. Guard redirects too, including those after loadURL.
    on('will-frame-navigate', (event) => {
      // will-navigate only covers the main frame. Child frames must not
      // load internal pages either, even inside an internal tab.
      if (!event.isMainFrame && isBoldUrl(event.url)) event.preventDefault();
    });
    on('will-navigate', (event) => {
      if (isBoldUrl(event.url)) {
        event.preventDefault();
      } else if (tab._internalView) {
        event.preventDefault();
        // Never let a website inherit the internal UI's JS exception.
        // Defer destruction until Electron finishes dispatching this event.
        queueMicrotask(() => {
          if (this.tabs.get(tab.id) === tab && tab.view.webContents === wc) {
            this._replaceTabView(tab, event.url);
          }
        });
      }
    });
    on('will-redirect', (event) => {
      if (isBoldUrl(event.url)) {
        event.preventDefault();
      } else if (event.isMainFrame && tab._internalView) {
        event.preventDefault();
        queueMicrotask(() => {
          if (this.tabs.get(tab.id) === tab && tab.view.webContents === wc) {
            this._replaceTabView(tab, event.url);
          }
        });
      }
    });

    // New-window / target=_blank requests open as a new tab in this
    // manager rather than an uncontrolled native window. bold:// is not
    // reachable this way either, for the same reason as above.
    wc.setWindowOpenHandler(({ url }) => {
      if (isBoldUrl(url)) return { action: 'deny' };
      this.createTab(url);
      return { action: 'deny' };
    });
  }

  applyFacebookFiltering(tab) {
    const contents = tab.view.webContents;
    if (contents.isDestroyed() || !isFacebookUrl(contents.getURL()) ||
        contents.getLastWebPreferences().javascript === false) return;
    const host = new URL(contents.getURL()).hostname;
    const enabled = Boolean(this.cosmetic?.isEnabledForHost(host));
    contents.executeJavaScriptInIsolatedWorld(1001, [{ code: facebookFilterScript(enabled) }]).catch(() => {});
  }

  _insertCosmeticCSS(tab, css) {
    const contents = tab.view.webContents;
    const state = tab._cosmeticCSS;
    if (!state || contents.isDestroyed()) return;
    const generation = state.generation;
    const pending = (async () => {
      try {
        const key = await contents.insertCSS(css);
        if (contents.isDestroyed()) return;
        if (tab._cosmeticCSS === state && state.generation === generation) {
          state.keys.add(key);
        } else {
          // A setting change, navigation or view replacement overtook this
          // insertion. Never let its late result leave an untracked style.
          await contents.removeInsertedCSS(key);
        }
      } catch {
        // Navigation and tab closure can invalidate either operation.
      }
    })();
    state.pending.add(pending);
    pending.then(() => state.pending.delete(pending));
    return pending;
  }

  async refreshCosmeticFiltering(tab) {
    const contents = tab.view.webContents;
    const state = tab._cosmeticCSS;
    if (!state || contents.isDestroyed()) return;
    const generation = ++state.generation;
    const keys = [...state.keys];
    state.keys.clear();
    await Promise.all([
      ...state.pending,
      ...keys.map(key => contents.removeInsertedCSS(key).catch(() => {})),
    ]);
    if (contents.isDestroyed() || tab._cosmeticCSS !== state || state.generation !== generation) return;
    await Promise.all([
      this._applyCosmeticFilters(tab),
      this._applyBraveEngineCosmetics(tab, { injectScriptlets: false }),
    ]);
  }

  _applyCosmeticFilters(tab) {
    if (!this.cosmetic) return;
    let host;
    try {
      host = new URL(tab.view.webContents.getURL()).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!host) return;
    if (!this.cosmetic.isEnabledForHost(host)) return;

    const css = this.cosmetic.engine.cssForHost(host);
    if (css) {
      return this._insertCosmeticCSS(tab, css);
    }
  }

  /** Cosmetic hiding + scriptlet injection from the Brave adblock-rust
   * engine, when one was successfully built for this profile (see
   * main.js's setupAdBlockForProfile / braveEngine.js). Fully independent
   * of _applyCosmeticFilters above — if the Brave engine isn't available,
   * this is simply a no-op and the hand-rolled engine's rules (already
   * applied above) still stand on their own.
   *
   * `injected_script` (when non-empty) is uBlock-Origin-format scriptlet
   * code the matched filter list asked to run on this page — e.g. the
   * kind of rule that neutralizes an ad-insertion API at the source
   * rather than reacting to it afterward. It only comes from resources
   * explicitly loaded via `useResources()` when the engine was built
   * (see FILTERS.md) — with no resources loaded, this will simply always
   * be empty, and only `hide_selectors` (CSS) has any effect. */
  _applyBraveEngineCosmetics(tab, { injectScriptlets = true } = {}) {
    if (!this.brave) return;
    const engine = this.brave.get();
    if (!engine) return;

    let host;
    let url;
    try {
      url = tab.view.webContents.getURL();
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!host) return;
    if (this.cosmetic && !this.cosmetic.isEnabledForHost(host)) return;

    const resources = braveEngine.urlCosmeticResources(engine, url);
    if (!resources) return;

    const css = braveEngine.cssFromHideSelectors(resources.hide_selectors);
    const inserted = css ? this._insertCosmeticCSS(tab, css) : undefined;
    if (injectScriptlets && resources.injected_script && tab.view.webContents.getLastWebPreferences().javascript !== false) {
      tab.view.webContents.executeJavaScript(resources.injected_script, true).catch(() => {});
    }
    return inserted;
  }

  activateTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;

    // Don't leave the window stuck in fullscreen while showing a
    // different tab than the one that actually requested it (e.g.
    // Ctrl+Tab away from a fullscreen video). Ask the page itself to
    // exit — that fires our leave-html-full-screen listener, which does
    // the actual state cleanup and un-fullscreens the window, in one
    // place rather than duplicated here.
    if (this._htmlFullscreenTabId && this._htmlFullscreenTabId !== id) {
      const fsTab = this.tabs.get(this._htmlFullscreenTabId);
      if (fsTab) {
        fsTab.view.webContents
          .executeJavaScript('document.exitFullscreen().catch(() => {})')
          .catch(() => {});
      }
    }

    if (this.activeId && this.tabs.has(this.activeId)) {
      this.win.contentView.removeChildView(this.tabs.get(this.activeId).view);
    }
    this.activeId = id;
    this.win.contentView.addChildView(tab.view);
    this._layoutActiveView();
    this._emit();
  }

  setChromePanelBottom(bottom) {
    if (this._disposed || this.win.isDestroyed() || !Number.isFinite(bottom) || bottom < 0) return;
    const opening = this._chromePanelBottom === 0 && bottom > 0;
    this._chromePanelBottom = Math.ceil(bottom);
    this._layoutActiveView();
    if (opening) this.win.webContents.focus();
  }

  _layoutActiveView() {
    if (this._disposed || this.win.isDestroyed() || !this.activeId) return;
    const tab = this.tabs.get(this.activeId);
    if (!tab) return;
    const bounds = this.win.getContentBounds();

    if (this._htmlFullscreenTabId === this.activeId && this._chromePanelBottom === 0) {
      // A page in this tab (e.g. YouTube's player) requested HTML5
      // fullscreen — cover the entire window, including the area where
      // the toolbar/tab strip normally sit. Those are just painted at
      // the top of the window's own base content; this view is a child
      // view stacked above it, so expanding it over that area is what
      // actually hides them from view (see the enter-html-full-screen
      // listener in _wireEvents).
      tab.view.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
      return;
    }

    const top = Math.min(bounds.height, Math.max(TOOLBAR_HEIGHT, this._chromePanelBottom));
    tab.view.setBounds({
      x: 0,
      y: top,
      width: bounds.width,
      height: Math.max(0, bounds.height - top),
    });
  }

  closeTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;

    this._closedStack.push({ url: tab.url, pinned: tab.pinned });
    if (this._closedStack.length > 20) this._closedStack.shift();

    if (this._htmlFullscreenTabId === id) {
      // The tab being closed was the one in fullscreen — the webContents
      // is about to be destroyed, so leave-html-full-screen may never
      // fire for it. Clean up directly rather than relying on that event.
      this._htmlFullscreenTabId = null;
      if (this.win.isFullScreen()) this.win.setFullScreen(false);
    }

    if (this.activeId === id) {
      this.win.contentView.removeChildView(tab.view);
    }
    this.tabs.delete(id);
    this.order = this.order.filter((t) => t !== id);
    this._disposeTab(tab);

    if (this.activeId === id) {
      const next = this.order[this.order.length - 1] || null;
      this.activeId = null;
      if (next) this.activateTab(next);
    }
    this._emit();
  }

  _disposeTab(tab) {
    const contents = tab.view.webContents;
    tab._cosmeticCSS = null;
    for (const [event, listener] of tab._listeners) contents.removeListener(event, listener);
    tab._listeners = [];
    if (!contents.isDestroyed()) {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      // A window that has already closed cannot wait on a page's unload prompt.
      contents.close({ waitForBeforeUnload: false });
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.win.removeListener('resize', this._onResize);
    this.win.removeListener('leave-full-screen', this._onLeaveFullScreen);
    this.win.removeListener('closed', this._onWindowClosed);
    if (!this.win.isDestroyed() && this.activeTab()) {
      this.win.contentView.removeChildView(this.activeTab().view);
    }
    const tabs = [...this.tabs.values()];
    this.tabs.clear();
    this.order = [];
    this.activeId = null;
    this._htmlFullscreenTabId = null;
    this._closedStack = [];
    this.onTabUpdate = null;
    this.onBeforeInput = null;
    for (const tab of tabs) this._disposeTab(tab);
  }

  reopenClosedTab() {
    const last = this._closedStack.pop();
    if (last) this.createTab(last.url, { pinned: last.pinned });
  }

  duplicateTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.createTab(tab.url, { pinned: tab.pinned });
  }

  switchToNext() {
    if (this.order.length < 2) return;
    const idx = this.order.indexOf(this.activeId);
    this.activateTab(this.order[(idx + 1) % this.order.length]);
  }

  switchToPrevious() {
    if (this.order.length < 2) return;
    const idx = this.order.indexOf(this.activeId);
    this.activateTab(this.order[(idx - 1 + this.order.length) % this.order.length]);
  }

  setPinned(id, pinned) {
    const tab = this.tabs.get(id);
    if (tab) {
      tab.pinned = pinned;
      this._emit();
    }
  }

  setMuted(id, muted) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    tab.muted = muted;
    tab.view.webContents.setAudioMuted(muted);
    this._emit();
  }

  navigate(id, url) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const searchEngineUrl = this.profile.settings.get('searchEngineUrl', 'https://duckduckgo.com/?q=%s');
    const normalized = normalizeUrlOrSearch(url, searchEngineUrl);
    tab.sessionUrl = normalized;
    if (isBoldUrl(normalized) !== tab._internalView) {
      this._replaceTabView(tab, normalized);
      return;
    }
    tab.view.webContents.loadURL(normalized);
  }

  _replaceTabView(tab, url) {
    // The preload and JavaScript policy belong to a WebContents, not a
    // URL. Cross the internal/website boundary using fresh contents, with
    // fresh navigation history so Back cannot restore the other policy.
    const view = this._createView(url);
    const active = this.activeId === tab.id;
    if (this._htmlFullscreenTabId === tab.id) {
      this._htmlFullscreenTabId = null;
      if (this.win.isFullScreen()) this.win.setFullScreen(false);
    }
    if (active) this.win.contentView.removeChildView(tab.view);
    this._disposeTab(tab);
    tab.view = view;
    tab._internalView = isBoldUrl(url);
    tab.url = url;
    tab.sessionUrl = url;
    tab.title = url;
    tab.loading = true;
    tab.favicon = null;
    view.webContents.setAudioMuted(tab.muted);
    this._wireEvents(tab);
    if (active) {
      this.win.contentView.addChildView(view);
      this._layoutActiveView();
    }
    view.webContents.loadURL(url);
    this._emit();
  }

  goBack(id) {
    const tab = this.tabs.get(id);
    const history = tab?.view.webContents.navigationHistory;
    if (history?.canGoBack()) history.goBack();
  }

  goForward(id) {
    const tab = this.tabs.get(id);
    const history = tab?.view.webContents.navigationHistory;
    if (history?.canGoForward()) history.goForward();
  }

  reload(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (tab._errorPageUrl) {
      tab.view.webContents.loadURL(tab.url);
    } else {
      tab.view.webContents.reload();
    }
  }

  stop(id) {
    const tab = this.tabs.get(id);
    if (tab) tab.view.webContents.stop();
  }

  pageAction(id, action) {
    return runPageAction(this, this.tabs.get(id), action);
  }

  /** Opens/closes DevTools for a tab, detached (its own window) so it
   * doesn't fight the fixed WebContentsView layout used for the tab
   * content itself. Essential for diagnosing exactly the kind of "a
   * site-specific script stopped matching the live DOM" issue described
   * in FILTERS.md — lets you actually inspect what's on the page instead
   * of guessing. */
  toggleDevTools(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const wc = tab.view.webContents;
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
    } else {
      wc.openDevTools({ mode: 'detach' });
    }
  }

  activeTab() {
    return this.activeId ? this.tabs.get(this.activeId) : null;
  }

  serializeSession() {
    return {
      activeIndex: Math.max(0, this.order.indexOf(this.activeId)),
      tabs: this.order.map(id => {
        const tab = this.tabs.get(id);
        return { url: tab.sessionUrl, pinned: tab.pinned, muted: tab.muted };
      }),
    };
  }

  serialize() {
    return {
      activeId: this.activeId,
      tabs: this.order.map((id) => {
        const t = this.tabs.get(id);
        return {
          id: t.id,
          url: t.url,
          title: t.title,
          loading: t.loading,
          pinned: t.pinned,
          muted: t.muted,
          favicon: t.favicon,
          private: t.private,
          canGoBack: t.view.webContents.navigationHistory.canGoBack(),
          canGoForward: t.view.webContents.navigationHistory.canGoForward(),
        };
      }),
    };
  }

  _emit() {
    if (!this._disposed && this.onTabUpdate) this.onTabUpdate(this.serialize());
  }
}

function normalizeUrlOrSearch(input, searchEngineUrl = 'https://duckduckgo.com/?q=%s') {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.\-]*:\/\//i.test(trimmed)) return trimmed; // includes bold://
  if (/^localhost(:\d+)?/i.test(trimmed)) return 'http://' + trimmed;
  // Looks like a bare domain (has a dot, no spaces) -> treat as URL.
  if (/^[^\s]+\.[^\s]{2,}$/.test(trimmed) && !trimmed.includes(' ')) {
    return 'https://' + trimmed;
  }
  // Otherwise treat as a search query, using the user's configured
  // search engine (Settings -> Search). Falls back to a neutral default.
  return settingOrDefault('searchEngineUrl', searchEngineUrl).replaceAll('%s', encodeURIComponent(trimmed));
}

function errorPageHtml(url, description, code) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  return `<html><body style="font-family:sans-serif;padding:2rem;color:#333;">
    <h2>This page didn't load</h2>
    <p><strong>URL:</strong> ${esc(url)}</p>
    <p><strong>Error:</strong> ${esc(description)} (${esc(code)})</p>
  </body></html>`;
}

module.exports = { TabManager, normalizeUrlOrSearch, DEFAULT_NEW_TAB_URL };
