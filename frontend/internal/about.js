'use strict';

async function render() {
  const settings = await window.boldInternal.getSettings();
  const isDark = settings.theme === 'dark';
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  const wordmark = document.getElementById('wordmark');
  if (wordmark) wordmark.src = isDark ? 'logo-wordmark-dark.png' : 'logo-wordmark.png';

  const info = await window.boldInternal.getAppInfo();
  const dl = document.getElementById('info');
  const rows = [
    ['Version', info.appVersion],
    ['Tauri', info.tauriVersion],
    ['Microsoft Edge WebView2', info.webViewVersion],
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
