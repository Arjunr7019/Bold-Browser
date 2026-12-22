'use strict';

const nav = document.getElementById('sectionNav');
const sections = document.querySelectorAll('.settings-section');

nav.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-section]');
  if (!btn) return;
  nav.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  sections.forEach((s) => s.classList.toggle('hidden', s.id !== btn.dataset.section));
});

const fields = {
  homepage: document.getElementById('homepage'),
  startupBehavior: document.getElementById('startupBehavior'),
  theme: document.getElementById('theme'),
  searchEngineUrl: document.getElementById('searchEngineUrl'),
  javascriptEnabled: document.getElementById('javascriptEnabled'),
  httpsUpgrade: document.getElementById('httpsUpgrade'),
  adBlockEnabled: document.getElementById('adBlockEnabled'),
  cosmeticFilteringEnabled: document.getElementById('cosmeticFilteringEnabled'),
  youtubeAdSkipEnabled: document.getElementById('youtubeAdSkipEnabled'),
  downloadLocation: document.getElementById('downloadLocation'),
  askWhereToSaveDownloads: document.getElementById('askWhereToSaveDownloads'),
  hardwareAcceleration: document.getElementById('hardwareAcceleration'),
};

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
}

async function loadSettings() {
  const settings = await window.boldInternal.getSettings();
  for (const [key, el] of Object.entries(fields)) {
    if (!(key in settings)) continue;
    if (el.type === 'checkbox') el.checked = Boolean(settings[key]);
    else el.value = settings[key];
  }
  applyTheme(settings.theme);
}

for (const [key, el] of Object.entries(fields)) {
  const errorEl = document.createElement('p');
  errorEl.id = `${key}Error`;
  errorEl.className = 'setting-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;
  el.closest('label').after(errorEl);
  el.setAttribute('aria-describedby', [el.getAttribute('aria-describedby'), errorEl.id].filter(Boolean).join(' '));
  const clearError = () => {
    errorEl.hidden = true;
    errorEl.textContent = '';
    el.removeAttribute('aria-invalid');
    el.setCustomValidity('');
  };
  el.addEventListener('input', clearError);
  const eventName = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'blur';
  let revision = 0;
  el.addEventListener(eventName, async () => {
    const currentRevision = ++revision;
    const value = el.type === 'checkbox' ? el.checked : el.value;
    let result;
    try {
      result = await window.boldInternal.setSetting(key, value);
    } catch {
      result = { ok: false, error: 'Could not save this setting. Try again.' };
    }
    if (currentRevision !== revision || value !== (el.type === 'checkbox' ? el.checked : el.value)) return;
    if (result?.ok) {
      clearError();
      if (el.type !== 'checkbox') el.value = result.value;
    } else {
      const message = result?.error || 'Could not save this setting. Try again.';
      errorEl.textContent = message;
      errorEl.hidden = false;
      el.setAttribute('aria-invalid', 'true');
      el.setCustomValidity(message);
    }
  });
}

// Live preview: apply immediately on selection, don't wait for the
// round-trip through main -> other windows.
fields.theme.addEventListener('change', () => applyTheme(fields.theme.value));

document.getElementById('btnUpdateLists').addEventListener('click', async () => {
  const statusEl = document.getElementById('updateStatus');
  statusEl.textContent = 'Updating...';
  const result = await window.boldInternal.updateFilterLists();
  statusEl.textContent = result.ok ? 'Filter lists updated.' : `Update failed: ${result.error || 'unknown error'}`;
});

document.getElementById('btnClearData').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const statusEl = document.getElementById('clearDataStatus');
  button.disabled = true;
  statusEl.textContent = 'Clearing...';
  const options = {
    history: document.getElementById('clearHistoryChk').checked,
    cache: document.getElementById('clearCacheChk').checked,
    cookies: document.getElementById('clearCookiesChk').checked,
  };
  try {
    const result = await window.boldInternal.clearBrowsingData(options);
    statusEl.textContent = result?.ok ? 'Done.' : (result?.error || 'Could not clear browsing data. Please try again.');
  } catch {
    statusEl.textContent = 'Could not clear browsing data. Some selected data may have been cleared. Please try again.';
  } finally {
    button.disabled = false;
  }
});

async function loadPermissions() {
  const tbody = document.querySelector('#permissionsTable tbody');
  const entries = await window.boldInternal.getPermissions();
  tbody.innerHTML = '';
  for (const entry of entries) {
    const tr = document.createElement('tr');

    const siteTd = document.createElement('td');
    siteTd.textContent = entry.origin;
    const permTd = document.createElement('td');
    permTd.textContent = entry.permission;
    const decisionTd = document.createElement('td');
    decisionTd.textContent = entry.decision;
    const actionTd = document.createElement('td');
    const removeBtn = document.createElement('button');
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', async () => {
      await window.boldInternal.removePermission(entry.origin, entry.permission);
      loadPermissions();
    });
    actionTd.appendChild(removeBtn);

    tr.append(siteTd, permTd, decisionTd, actionTd);
    tbody.appendChild(tr);
  }
  if (entries.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = 'No remembered permission decisions yet.';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

loadSettings();
window.boldInternal.getAppInfo().then((info) => {
  if (info.platform === 'windows') {
    return loadPermissions();
  }
  document.getElementById('adBlockLabel').textContent = 'Enable Shields page filters';
  document.getElementById('permissionsHint').textContent = 'WebKit manages site permissions on this platform.';
  document.getElementById('permissionsTable').hidden = true;
  if (info.platform === 'macos') {
    document.querySelector('[data-section="advanced"]').hidden = true;
  }
});
