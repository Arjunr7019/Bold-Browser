'use strict';

async function render() {
  const settings = await window.boldInternal.getSettings();
  document.documentElement.setAttribute('data-theme', settings.theme === 'dark' ? 'dark' : 'light');

  const info = await window.boldInternal.getAppInfo();
  const dl = document.getElementById('info');
  const rows = [
    ['Version', info.appVersion],
    ['Electron', info.electronVersion],
    ['Chromium', info.chromeVersion],
    ['Node.js', info.nodeVersion],
    ['V8', info.v8Version],
    ['OS', info.platform + ' ' + info.arch],
  ];
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    dl.append(dt, dd);
  }
}

render();
