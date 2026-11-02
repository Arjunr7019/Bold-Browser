'use strict';

const { SessionStore } = require('./store');

// Only normal windows are registered here. Keep snapshots independent of native
// views so the closed event can run after TabManager has disposed its tabs.
class SessionPersistence {
  constructor(filePath) {
    this.store = new SessionStore(filePath);
    this.windows = new Map();
    this.timer = null;
    this.quitting = false;
  }

  savedWindows() {
    return this.store.windows;
  }

  updateWindow(id, snapshot) {
    if (this.quitting) return;
    if (JSON.stringify(this.windows.get(id)) === JSON.stringify(snapshot)) return;
    this.windows.set(id, snapshot);
    // Save during browsing as well as shutdown, without writing for every title,
    // favicon or loading-state update. A fixed delay also bounds crash losses.
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 250);
      this.timer.unref();
    }
  }

  closeWindow(id) {
    if (this.quitting || !this.windows.has(id)) return;
    // Closing the last normal window must retain its tabs, even if a private
    // window keeps the app alive. Other closed windows should stay closed.
    if (this.windows.size === 1) {
      this.flush();
      this.windows.delete(id);
    } else {
      this.windows.delete(id);
      this.flush();
    }
  }

  beginQuit() {
    this.flush();
    // app.quit closes windows one by one; those events must not shrink the
    // complete snapshot taken before the first window is destroyed.
    this.quitting = true;
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.windows.size) return;
    try {
      this.store.save([...this.windows.values()]);
    } catch (error) {
      console.error('[session] Could not save open tabs:', error);
    }
  }
}

module.exports = { SessionPersistence };
