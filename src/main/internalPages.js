'use strict';

const fs = require('fs');
const path = require('path');
const { protocol } = require('electron');

const INTERNAL_DIR = path.join(__dirname, '..', 'renderer', 'internal');

// Maps bold://<page> to a file under src/renderer/internal/. Deliberately
// a fixed allowlist, not a generic file-path join from the requested URL
// — prevents any kind of path-traversal via a crafted bold://../../x URL
// (Phase 19: strict URL validation, safe path handling).
const PAGES = {
  settings: 'settings.html',
  about: 'about.html',
  extensions: 'extensions.html',
};

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
};

// Match the page surfaces in renderer/internal/internal.css while the native
// view is still blank, before the document's stylesheet can paint.
function internalPageBackground(theme) {
  return theme === 'dark' ? '#1e1f22' : '#fafafa';
}

/** Must be called before app.whenReady() — Electron requires privileged
 * scheme registration at module load time. */
function registerBoldScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'bold',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: false,
      },
    },
  ]);
}

/** Must be called after app.whenReady(), once per session that will ever
 * load a bold:// page. The module-level `protocol.handle()` API only
 * registers a handler for session.defaultSession — any other session
 * (e.g. the 'persist:default' partition every normal-profile tab
 * actually uses, or an incognito partition) needs its OWN registration
 * via `ses.protocol.handle()`, or requests to bold:// in that session
 * silently abort (Chromium reports ERR_ABORTED for an unhandled custom
 * scheme) with no visible error. This is what previously caused
 * bold://settings to render as a blank tab: the handler existed, but
 * only on a session no tab was ever using.
 *
 * Serves only the fixed allowlisted pages above — a request for
 * anything else gets a 404, never a filesystem read outside
 * INTERNAL_DIR (Phase 18: don't let websites register or spoof these
 * schemes; this handler is the only thing that can ever answer for
 * bold://, and it only ever serves known-good files). */
const registeredSessions = new WeakSet();

function registerBoldProtocolHandlerForSession(ses, { getTheme = () => 'light' } = {}) {
  if (registeredSessions.has(ses)) return; // avoid "second handler" errors
  registeredSessions.add(ses);

  ses.protocol.handle('bold', (request) => {
    const url = new URL(request.url);
    const page = url.hostname; // e.g. bold://settings -> hostname === 'settings'

    if (!PAGES[page]) {
      return new Response('Not found', { status: 404 });
    }

    // Root request for a known page -> its html file. Any sub-path (e.g.
    // bold://settings/settings.js referenced from the html) -> that
    // bare filename, still always resolved against the single fixed
    // INTERNAL_DIR — never a path built from untrusted traversal
    // segments (Phase 19: safe path handling).
    const isRoot = !url.pathname || url.pathname === '/';
    const requestedName = isRoot ? PAGES[page] : path.basename(url.pathname);
    const resolved = path.resolve(path.join(INTERNAL_DIR, requestedName));

    if (!resolved.startsWith(path.resolve(INTERNAL_DIR) + path.sep) && resolved !== path.resolve(INTERNAL_DIR)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return new Response('Not found', { status: 404 });
    }

    const ext = path.extname(resolved);
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    let body = fs.readFileSync(resolved);
    const headers = { 'content-type': contentType };
    if (ext === '.html') {
      // Resolve the requesting session's current theme before parsing/painting,
      // rather than waiting for each renderer's asynchronous settings request.
      const theme = getTheme() === 'dark' ? 'dark' : 'light';
      body = body.toString('utf8').replace('<html>', `<html data-theme="${theme}">`);
      headers['cache-control'] = 'no-store';
    }
    return new Response(body, { headers });
  });
}

module.exports = { registerBoldScheme, registerBoldProtocolHandlerForSession, internalPageBackground, PAGES };
