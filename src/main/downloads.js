'use strict';

const path = require('path');
const fs = require('fs');
const { app } = require('electron');

// Normal windows share a session. Keep one native listener and route each
// download to one live window subscriber, using its requesting contents.
const sessions = new WeakMap();

function sessionDownloads(ses) {
  let state = sessions.get(ses);
  if (!state) {
    const subscribers = new Set();
    const onDownload = (_event, item, contents) => {
      for (const subscriber of subscribers) {
        if (subscriber.ownsWebContents(contents)) {
          subscriber.handleDownload(item);
          break;
        }
      }
    };
    state = { subscribers, onDownload };
    sessions.set(ses, state);
    ses.on('will-download', onDownload);
  }
  return state;
}

/**
 * Attaches safe download handling to a session.
 *
 * Security note (mirrors docs/threat-model.md path-traversal mitigation
 * in the CEF sibling project): the suggested filename from a download is
 * never trusted as-is for the final path. It's sanitized to a bare
 * filename (no directory components). Every candidate save path is resolved
 * and checked against the downloads directory before any filesystem lookup.
 */
function attachDownloadsToSession(ses, { onUpdate, getDownloadsDir, ownsWebContents = () => false } = {}) {
  let disposed = false;
  const active = new Map();
  const notify = record => { if (!disposed && onUpdate) onUpdate(record); };
  const handleDownload = (item) => {
    if (disposed) return;
    let downloadsDir = (getDownloadsDir && getDownloadsDir()) || app.getPath('downloads');
    if (!downloadsDir || !fs.existsSync(downloadsDir) || !fs.statSync(downloadsDir).isDirectory()) {
      downloadsDir = app.getPath('downloads'); // configured dir missing/invalid -> safe fallback
    }
    const safeName = sanitizeFilename(item.getFilename());
    let targetPath;
    try {
      targetPath = dedupeIfExists(downloadsDir, safeName);
    } catch {
      item.cancel();
      return;
    }

    item.setSavePath(targetPath);

    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      filename: safeName,
      path: targetPath,
      totalBytes: item.getTotalBytes(),
      receivedBytes: 0,
      state: 'progressing',
    };

    const onUpdated = (_e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.state = state; // 'progressing' | 'interrupted'
      notify(record);
    };

    const onDone = (_e, state) => {
      item.removeListener('updated', onUpdated);
      active.delete(item);
      record.state = state; // 'completed' | 'cancelled' | 'interrupted'
      notify(record);
    };
    active.set(item, { onUpdated, onDone });
    item.on('updated', onUpdated);
    item.once('done', onDone);
    notify(record);
  };
  const state = sessionDownloads(ses);
  const subscriber = { ownsWebContents, handleDownload };
  state.subscribers.add(subscriber);
  return ({ cancel = false } = {}) => {
    if (disposed) return;
    disposed = true;
    state.subscribers.delete(subscriber);
    if (state.subscribers.size === 0) {
      ses.removeListener('will-download', state.onDownload);
      sessions.delete(ses);
    }
    for (const [item, { onUpdated, onDone }] of active) {
      item.removeListener('updated', onUpdated);
      item.removeListener('done', onDone);
      if (cancel) item.cancel();
    }
    active.clear();
  };
}

/** Strips any path components and disallowed characters, leaving a bare,
 * safe filename. Never trust a suggested filename as a path. */
function sanitizeFilename(name) {
  // Treat both slash styles as separators, even on POSIX hosts.
  const base = path.win32.basename(name || 'download');
  const cleaned = base.replace(/[^a-zA-Z0-9._\-() ]/g, '_').replace(/[. ]+$/g, '');
  if (!cleaned) return 'download'; // Includes ".", "..", and whitespace-only names.
  // Device names remain reserved with extensions and in any letter case.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/i.test(cleaned)) return `_${cleaned}`;
  return cleaned;
}

function containedDownloadPath(downloadsDir, filename) {
  const root = path.resolve(downloadsDir);
  const target = path.resolve(root, filename);
  const relative = path.relative(root, target);
  // Require an immediate child, rejecting the root itself and all traversal.
  if (!relative || relative === '..' || path.isAbsolute(relative) || path.basename(relative) !== relative) {
    throw new Error('Download target must be a file inside the downloads directory');
  }
  return target;
}

function dedupeIfExists(downloadsDir, filename) {
  const targetPath = containedDownloadPath(downloadsDir, filename);
  if (!fs.existsSync(targetPath)) return targetPath;
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let i = 1;
  let candidate;
  do {
    candidate = containedDownloadPath(downloadsDir, `${base} (${i})${ext}`);
    i += 1;
  } while (fs.existsSync(candidate));
  return candidate;
}

module.exports = { attachDownloadsToSession, sanitizeFilename };
