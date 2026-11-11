'use strict';

const path = require('node:path');
const { app, Menu, dialog, clipboard } = require('electron');

const documentUrl = url => /^(https?|file):/i.test(url);
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function isCurrent(manager, tab, contents) {
  return !manager.win.isDestroyed() && manager.tabs.get(tab.id) === tab &&
    tab.view.webContents === contents && !contents.isDestroyed();
}

async function showMessage(manager, options) {
  if (!manager.win.isDestroyed()) return dialog.showMessageBox(manager.win, options);
}

async function savePage(manager, tab, contents) {
  const url = contents.getURL();
  let name = (contents.getTitle() || 'page').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .slice(0, 120).replace(/[. ]+$/, '') || 'page';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
  const result = await dialog.showSaveDialog(manager.win, {
    title: 'Save page as',
    defaultPath: path.join(manager.profile.settings.get('downloadLocation') || app.getPath('downloads'), name + '.html'),
    filters: [
      { name: 'Webpage, complete', extensions: ['html', 'htm'] },
      { name: 'Webpage, single file', extensions: ['mhtml'] },
    ],
  });
  if (result.canceled || !result.filePath || !isCurrent(manager, tab, contents) || contents.getURL() !== url) return;
  await contents.savePage(result.filePath, /\.mhtml$/i.test(result.filePath) ? 'MHTML' : 'HTMLComplete');
}

function printPage(contents) {
  return new Promise((resolve, reject) => {
    contents.print({ silent: false, printBackground: true }, (success, reason) => {
      if (success || /cancel/i.test(reason)) resolve();
      else reject(new Error(reason || 'The page could not be printed. Check your printer settings and try again.'));
    });
  });
}

// Read text in an isolated world and render only escaped text. Website markup,
// scripts, frames, forms and remote resources never enter the reading document.
async function openReadingMode(manager, tab, contents) {
  const url = contents.getURL();
  const article = await contents.executeJavaScriptInIsolatedWorld(999, [{ code: `(() => {
    const excluded = 'nav, aside, header, footer, script, style, noscript, form, button, [hidden], [aria-hidden="true"]';
    const candidates = [...document.querySelectorAll('article, main, [role="main"]')]
      .filter(node => node.innerText.trim().length > 200);
    const root = candidates.sort((a, b) => b.innerText.length - a.innerText.length)[0] || document.body;
    if (!root) return { title: document.title, blocks: [] };
    const blocks = [...root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,blockquote,pre')]
      .filter(node => !node.closest(excluded) && node.getClientRects().length &&
        !node.parentElement.closest('p,li,blockquote,pre'))
      .map(node => ({ tag: node.tagName.toLowerCase(), text: node.innerText.trim() }))
      .filter(block => block.text);
    if (!blocks.length && root.innerText.trim()) blocks.push({ tag: 'p', text: root.innerText.trim() });
    return { title: document.title, blocks };
  })()` }]);
  if (!isCurrent(manager, tab, contents) || contents.getURL() !== url) return;
  if (!article.blocks.length) {
    await showMessage(manager, { type: 'info', message: 'No readable text found', detail: 'Try reading mode on a page with an article or other text content.' });
    return;
  }
  const dark = manager.profile.settings.get('theme', 'light') === 'dark';
  const heading = article.blocks.findIndex(block => block.tag === 'h1');
  const title = escapeHtml(heading >= 0 ? article.blocks[heading].text : article.title || 'Reading mode');
  if (heading >= 0) article.blocks.splice(heading, 1);
  const blocks = article.blocks.map(block => {
    const tag = /^(h[1-6]|p|li|blockquote|pre)$/.test(block.tag) ? block.tag : 'p';
    // List items become paragraphs so extracted fragments remain valid HTML.
    const element = tag === 'li' ? 'p' : tag;
    return `<${element}>${escapeHtml(block.text)}</${element}>`;
  }).join('\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>${title} — Reading mode</title><style>
    :root { color-scheme: ${dark ? 'dark' : 'light'}; }
    body { margin: 0; padding: 32px 24px 64px; background: ${dark ? '#1e1f22' : '#faf9f6'}; color: ${dark ? '#e8e8ea' : '#222222'}; }
    main { max-width: 68ch; margin: auto; font: 20px/1.75 Georgia, serif; overflow-wrap: anywhere; }
    .source { font: 14px/1.6 system-ui, sans-serif; margin-bottom: 32px; }
    a { color: ${dark ? '#b8a2ef' : '#6541af'}; text-underline-offset: 3px; }
    a:focus-visible { outline: 2px solid currentColor; outline-offset: 4px; }
    h1 { font-size: 2em; line-height: 1.2; } h2,h3,h4,h5,h6 { line-height: 1.35; margin-top: 1.8em; }
    p { white-space: pre-line; } pre { white-space: pre-wrap; font-size: .85em; }
    blockquote { margin-inline: 1em; font-style: italic; }
    ::selection { background: ${dark ? '#6541af' : '#dfd3f5'}; }
    @media (max-width: 600px) { body { padding: 24px 16px; } main { font-size: 18px; } }
    @media print { body { background: white; color: black; padding: 0; } }
    </style></head><body><main><div class="source">Reading mode · <a href="${escapeHtml(url)}">Open original page</a></div>
    <h1>${title}</h1>${blocks}</main></body></html>`;
  manager.createTab('data:text/html;charset=utf-8,' + encodeURIComponent(html));
}

const casting = new WeakSet();
async function castPage(manager, tab, contents) {
  if (casting.has(contents)) return;
  if (contents.debugger.isAttached()) {
    await showMessage(manager, { type: 'info', message: 'Close DevTools before casting', detail: 'Then choose Cast again to search for devices.' });
    return;
  }
  casting.add(contents);
  let attached = false;
  let sinks = [];
  let issue = '';
  const onMessage = (_event, method, params) => {
    if (method === 'Cast.sinksUpdated') sinks = params.sinks || [];
    if (method === 'Cast.issueUpdated') issue = params.issueMessage || '';
  };
  try {
    contents.debugger.attach('1.3');
    attached = true;
    contents.debugger.on('message', onMessage);
    try {
      await contents.debugger.sendCommand('Cast.enable');
    } catch {
      await showMessage(manager, { type: 'info', message: 'Casting is unavailable in this build', detail: 'This version of the browser does not provide a Cast device service.' });
      return;
    }
    while (isCurrent(manager, tab, contents)) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      if (!isCurrent(manager, tab, contents)) return;
      const devices = [...sinks];
      const result = await showMessage(manager, {
        type: 'info', title: 'Cast tab',
        message: devices.length ? 'Choose a device' : 'No Cast devices found',
        detail: issue || 'Connect a Cast device to the same network as this computer.',
        buttons: [...devices.map(sink => sink.session ? `Stop casting to ${sink.name}` : sink.name), 'Search again', 'Cancel'],
        defaultId: devices.length, cancelId: devices.length + 1, noLink: true,
      });
      if (!result || !isCurrent(manager, tab, contents) || result.response > devices.length) return;
      if (result.response === devices.length) continue;
      const sink = devices[result.response];
      await contents.debugger.sendCommand(sink.session ? 'Cast.stopCasting' : 'Cast.startTabMirroring', { sinkName: sink.name });
      return;
    }
  } finally {
    contents.debugger.removeListener('message', onMessage);
    if (attached && !contents.isDestroyed() && contents.debugger.isAttached()) {
      await contents.debugger.sendCommand('Cast.disable').catch(() => {});
      contents.debugger.detach();
    }
    casting.delete(contents);
  }
}

async function runPageAction(manager, tab, action, params = {}, contents = tab?.view.webContents) {
  if (!tab || !contents || !isCurrent(manager, tab, contents)) return;
  try {
    switch (action) {
      case 'back': return manager.goBack(tab.id);
      case 'forward': return manager.goForward(tab.id);
      case 'reload': return manager.reload(tab.id);
      case 'save': return await savePage(manager, tab, contents);
      case 'print': return await printPage(contents);
      case 'cast':
        if (documentUrl(contents.getURL())) await castPage(manager, tab, contents);
        return;
      case 'reader':
        if (documentUrl(contents.getURL())) await openReadingMode(manager, tab, contents);
        return;
      case 'source':
        if (documentUrl(contents.getURL())) manager.createTab('view-source:' + contents.getURL());
        return;
      case 'inspect':
        contents.openDevTools({ mode: 'detach' });
        contents.inspectElement(params.x || 0, params.y || 0);
        return;
    }
  } catch (error) {
    await showMessage(manager, { type: 'error', message: 'Could not complete this page action', detail: error.message });
  }
}

function buildPageContextMenu(manager, tab, contents, params) {
  const item = (label, action, accelerator, enabled = true) => ({
    label, enabled, accelerator, registerAccelerator: false,
    click: () => runPageAction(manager, tab, action, params, contents),
  });
  const history = contents.navigationHistory;
  const isDocument = documentUrl(contents.getURL());
  const template = [
    item('Back', 'back', 'Alt+Left', history.canGoBack()),
    item('Forward', 'forward', 'Alt+Right', history.canGoForward()),
    item('Reload', 'reload', 'CmdOrCtrl+R'),
    { type: 'separator' },
    item('Save as…', 'save', 'CmdOrCtrl+S'),
    item('Print…', 'print', 'CmdOrCtrl+P'),
    item('Cast…', 'cast', undefined, isDocument),
    item('Open in reading mode', 'reader', 'Alt+Shift+R', isDocument),
    { type: 'separator' },
    item('View page source', 'source', 'CmdOrCtrl+U', isDocument),
    item('Inspect', 'inspect', 'CmdOrCtrl+Shift+I'),
  ];
  // Explicit contents methods target the clicked tab even when another native
  // view owns focus (notably right-clicking a field in a WebContentsView).
  const editing = [];
  const flags = params.editFlags || {};
  for (const [label, method, flag] of params.isEditable
    ? [['Undo', 'undo', 'canUndo'], ['Redo', 'redo', 'canRedo'], ['Cut', 'cut', 'canCut'], ['Copy', 'copy', 'canCopy'], ['Paste', 'paste', 'canPaste'], ['Select all', 'selectAll', 'canSelectAll']]
    : params.selectionText ? [['Copy', 'copy', 'canCopy']] : []) {
    editing.push({ label, enabled: !!flags[flag], click: () => { if (isCurrent(manager, tab, contents)) contents[method](); } });
  }
  if (params.linkURL) editing.push({ label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) });
  if (editing.length) template.unshift(...editing, { type: 'separator' });
  return Menu.buildFromTemplate(template);
}

module.exports = { buildPageContextMenu, runPageAction };
