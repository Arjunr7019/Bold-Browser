'use strict';

// Exercise a light result returning to dark search results whose async theme
// script is still loading. Record changes to the real native canvas setter.
const { app, BrowserWindow, session, WebContentsView } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { TabManager } = require('../src/main/tabManager');

app.setPath('userData', path.join(__dirname, '../build/adblock-smoke/history-theme-' + Date.now()));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'BackForwardCache');
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => { console.error('History theme smoke timed out'); app.exit(1); }, 30000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const backgrounds = new WeakMap();
const changes = [];
const setter = WebContentsView.prototype.setBackgroundColor;
WebContentsView.prototype.setBackgroundColor = function (color) {
  backgrounds.set(this, color);
  changes.push(color);
  return setter.call(this, color);
};
async function until(check, message) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(message);
}
app.whenReady().then(async () => {
  for (const theme of ['light', 'dark']) {
    const ses = session.fromPartition('history-theme-' + theme);
    let finishTheme;
    ses.protocol.handle('https', request => {
      if (request.url.endsWith('/theme.js')) {
        return new Promise(resolve => {
          finishTheme = () => resolve(new Response("document.documentElement.style.backgroundColor = '#23252b'; document.body.style.color = 'white';", {
            headers: { 'content-type': 'text/javascript' },
          }));
        });
      }
      const search = request.url.startsWith('https://search.test/');
      return new Response(search
        ? '<!doctype html><title>Search results</title><script async src="/theme.js"></script><body><h1>Search results</h1><a href="https://result.test/">Result</a>'
        : request.url.endsWith('/transparent')
        ? '<!doctype html><title>Transparent light page</title><body style="color:black"><h1>Readable content</h1>'
        : '<!doctype html><html style="background:white;color:black"><title>Result</title><body><h1>Result</h1>', {
        headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
      });
    });
    const win = new BrowserWindow({ show: false, width: 900, height: 700 });
    await win.loadURL('data:text/html,<title>Browser chrome</title>');
    const manager = new TabManager(win, {
      ses, persistent: false, settings: { get: (key, fallback) => key === 'theme' ? theme : fallback },
    }, { onTabUpdate() {} });
    const tab = manager.createTab('https://search.test/results?q=browser');
    const contents = tab.view.webContents;
    contents.setBackgroundThrottling(false);
    await until(() => finishTheme, 'Initial theme script did not request');
    let loaded = once(contents, 'did-finish-load');
    finishTheme(); finishTheme = null;
    await loaded;
    await until(() => backgrounds.get(tab.view) === '#23252b', 'Search color was not remembered');

    loaded = once(contents, 'did-finish-load');
    await contents.executeJavaScript("document.querySelector('a').click(); true", true);
    await loaded;
    await until(() => backgrounds.get(tab.view) === '#ffffff', 'Light result must keep its authored color');
    const start = changes.length;
    const ready = once(contents, 'dom-ready');
    manager.goBack(tab.id);
    await ready;
    await until(() => finishTheme, 'History navigation did not request its theme');
    await pause(80); // Allow the DOMContentLoaded preload report and paint.
    const during = { native: backgrounds.get(tab.view), changes: changes.slice(start) };
    console.log(`RETURN ${theme}: ${JSON.stringify(during)}`);
    assert.equal(during.native, '#23252b', 'Unstyled search results must retain their remembered canvas until the theme script loads');
    loaded = once(contents, 'did-finish-load');
    finishTheme(); finishTheme = null;
    await loaded;
    await until(() => backgrounds.get(tab.view) === '#23252b', 'Restored search color was lost');
    assert.ok(!changes.slice(start).includes('#ffffff'), 'Returning to dark search must not reset the canvas to white');

    // A real transparent light page must still get a readable white canvas.
    loaded = once(contents, 'did-finish-load');
    await contents.loadURL('https://result.test/transparent');
    await loaded;
    await until(() => backgrounds.get(tab.view) === '#ffffff', 'Completed light pages must remain white');
    assert.equal(await contents.executeJavaScript('getComputedStyle(document.body).color'), 'rgb(0, 0, 0)');
    win.destroy();
  }
  clearTimeout(deadline);
  console.log('PASS history: dark search / light result / async theme restoration in light and dark browser themes');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
