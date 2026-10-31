'use strict';

const { randomUUID } = require('crypto');
const DENIED = { decision: 'denied', remember: false };

// Own prompt lifetimes independently of Electron's session-level handlers.
class PermissionPrompts {
  constructor(findWindow) {
    this.findWindow = findWindow;
    this.pending = new Map();
  }

  request(origin, permission, label, contents) {
    const win = contents && !contents.isDestroyed() ? this.findWindow(contents) : null;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve({ ...DENIED });
    const frame = contents.mainFrame;
    if (!frame || frame.isDestroyed() || frame.detached) return Promise.resolve({ ...DENIED });
    const id = randomUUID();
    return new Promise(resolve => {
      const cancel = () => this._settle(id, DENIED, true);
      const onNavigation = ({ isSameDocument, isMainFrame }) => {
        if (isMainFrame && !isSameDocument) cancel();
      };
      const listeners = [
        [contents, 'destroyed', cancel],
        [contents, 'render-process-gone', cancel],
        [contents, 'did-start-navigation', onNavigation],
        [win, 'closed', cancel],
        [win.webContents, 'destroyed', cancel],
        [win.webContents, 'render-process-gone', cancel],
        [win.webContents, 'did-start-navigation', onNavigation],
      ];
      this.pending.set(id, { win, contents, frame, resolve, listeners });
      for (const [target, event, listener] of listeners) target.on(event, listener);
      try {
        win.webContents.send('permission:request', { id, origin, permission, label });
      } catch {
        cancel();
      }
    });
  }

  respond(id, decision, remember, sender) {
    const request = this.pending.get(id);
    if (!request || sender !== request.win.webContents || !['granted', 'denied'].includes(decision)) return false;
    // Recheck document identity in case a response races teardown/navigation.
    if (!this._isCurrent(request)) {
      this._settle(id, DENIED, true);
      return false;
    }
    this._settle(id, { decision, remember: Boolean(remember) });
    return true;
  }

  cancelForWindow(win) {
    for (const [id, request] of this.pending) {
      if (request.win === win) this._settle(id, DENIED, true);
    }
  }

  _isCurrent({ win, contents, frame }) {
    try {
      return !win.isDestroyed() && !win.webContents.isDestroyed() && !contents.isDestroyed() &&
        !frame.isDestroyed() && !frame.detached && contents.mainFrame === frame && this.findWindow(contents) === win;
    } catch {
      return false; // Electron may have already disposed a native frame.
    }
  }

  _settle(id, response, cancelled = false) {
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    for (const [target, event, listener] of request.listeners) target.removeListener(event, listener);
    request.resolve({ ...response });
    if (cancelled && !request.win.isDestroyed() && !request.win.webContents.isDestroyed()) {
      try {
        request.win.webContents.send('permission:cancelled', id);
      } catch {
        // A disappearing toolbar must not interrupt cancellation of other requests.
      }
    }
  }
}

module.exports = { PermissionPrompts };
