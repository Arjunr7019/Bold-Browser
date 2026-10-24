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
    if (!win || win.isDestroyed()) return Promise.resolve({ ...DENIED });
    const id = randomUUID();
    return new Promise(resolve => {
      const cancel = () => this._settle(id, DENIED, true);
      const onNavigation = ({ isSameDocument, isMainFrame }) => {
        if (isMainFrame && !isSameDocument) cancel();
      };
      this.pending.set(id, { win, contents, resolve, cancel, onNavigation });
      contents.once('destroyed', cancel);
      contents.on('did-start-navigation', onNavigation);
      try {
        win.webContents.send('permission:request', { id, origin, permission, label });
      } catch {
        cancel();
      }
    });
  }

  respond(id, decision, remember, sender) {
    const request = this.pending.get(id);
    if (!request || request.win.isDestroyed() || request.contents.isDestroyed() ||
        sender !== request.win.webContents || !['granted', 'denied'].includes(decision)) return false;
    this._settle(id, { decision, remember: Boolean(remember) });
    return true;
  }

  cancelForWindow(win) {
    for (const [id, request] of this.pending) {
      if (request.win === win) this._settle(id, DENIED, true);
    }
  }

  _settle(id, response, cancelled = false) {
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    request.contents.removeListener('destroyed', request.cancel);
    request.contents.removeListener('did-start-navigation', request.onNavigation);
    request.resolve({ ...response });
    if (cancelled && !request.win.isDestroyed() && !request.win.webContents.isDestroyed()) {
      request.win.webContents.send('permission:cancelled', id);
    }
  }
}

module.exports = { PermissionPrompts };
