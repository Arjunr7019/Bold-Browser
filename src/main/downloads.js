'use strict';

const path = require('path');
const fs = require('fs');
const { app, dialog } = require('electron');

/**
 * Attaches safe download handling to a session.
 *
 * Security note (mirrors docs/threat-model.md path-traversal mitigation
 * in the CEF sibling project): the suggested filename from a download is
 * never trusted as-is for the final path. It's sanitized to a bare
 * filename (no directory components) and joined against the fixed
 * downloads directory only.
 */
function attachDownloadsToSession(ses, { onUpdate, getDownloadsDir, ownsWebContents = () => true } = {}) {
  let disposed = false;
  const active = new Map();
  const notify = record => { if (!disposed && onUpdate) onUpdate(record); };
  const onDownload = (event, item, webContents) => {
    if (disposed || !ownsWebContents(webContents)) return;
    let downloadsDir = (getDownloadsDir && getDownloadsDir()) || app.getPath('downloads');
    if (!downloadsDir || !fs.existsSync(downloadsDir) || !fs.statSync(downloadsDir).isDirectory()) {
      downloadsDir = app.getPath('downloads'); // configured dir missing/invalid -> safe fallback
    }
    const safeName = sanitizeFilename(item.getFilename());
    let targetPath = path.join(downloadsDir, safeName);
    targetPath = dedupeIfExists(targetPath);

    item.setSavePath(targetPath);

    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      filename: safeName,
      path: targetPath,
      totalBytes: item.getTotalBytes(),
      receivedBytes: 0,
      state: 'progressing',
    };
    notify(record);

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
  };
  ses.on('will-download', onDownload);
  return ({ cancel = false } = {}) => {
    if (disposed) return;
    disposed = true;
    ses.removeListener('will-download', onDownload);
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
  const base = path.basename(name || 'download');
  const cleaned = base.replace(/[^a-zA-Z0-9._\-() ]/g, '_');
  return cleaned || 'download';
}

function dedupeIfExists(targetPath) {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  let i = 1;
  let candidate;
  do {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  } while (fs.existsSync(candidate));
  return candidate;
}

module.exports = { attachDownloadsToSession, sanitizeFilename };
