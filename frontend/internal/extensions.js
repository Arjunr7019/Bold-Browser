'use strict';

const extList = document.getElementById('extList');
const addStatus = document.getElementById('addStatus');
const btnAddUnpacked = document.getElementById('btnAddUnpacked');

function statusInfo(ext) {
  if (ext.lastError) return { label: 'Error', cls: 'error' };
  if (!ext.enabled) return { label: 'Disabled', cls: 'disabled' };
  if (ext.running) return { label: 'Running', cls: 'running' };
  return { label: 'Disabled', cls: 'disabled' };
}

function renderExtension(ext) {
  const card = document.createElement('div');
  card.className = 'ext-card';

  const icon = document.createElement('div');
  icon.className = 'ext-icon';
  if (ext.iconUrl) {
    const img = document.createElement('img');
    img.src = ext.iconUrl;
    img.alt = '';
    icon.appendChild(img);
  } else {
    icon.textContent = '🧩';
  }

  const info = document.createElement('div');
  info.className = 'ext-info';

  const name = document.createElement('div');
  name.className = 'ext-name';
  name.textContent = ext.name || '(unnamed extension)';

  const meta = document.createElement('div');
  meta.className = 'ext-meta';
  meta.textContent = [ext.version, ext.id].filter(Boolean).join(' · ') || ext.path;

  const status = statusInfo(ext);
  const statusEl = document.createElement('span');
  statusEl.className = `ext-status ${status.cls}`;
  statusEl.textContent = status.label;

  info.append(name, meta, statusEl);

  if (ext.lastError) {
    const errEl = document.createElement('div');
    errEl.className = 'ext-error-text';
    errEl.textContent = ext.lastError;
    info.appendChild(errEl);
  }

  const actions = document.createElement('div');
  actions.className = 'ext-actions';

  if (ext.popupUrl) {
    const popupBtn = document.createElement('button');
    popupBtn.textContent = 'Open';
    popupBtn.title = "Open this extension's popup";
    popupBtn.addEventListener('click', () => window.boldInternal.openExtensionPopup(ext.id));
    actions.appendChild(popupBtn);
  }

  const toggleLabel = document.createElement('label');
  toggleLabel.className = 'switch';
  const toggleInput = document.createElement('input');
  toggleInput.type = 'checkbox';
  toggleInput.checked = ext.enabled;
  toggleInput.title = ext.enabled ? 'Disable' : 'Enable';
  toggleInput.addEventListener('change', async () => {
    toggleInput.disabled = true;
    await window.boldInternal.setExtensionEnabled(ext.id, toggleInput.checked);
    await loadExtensions();
  });
  const toggleTrack = document.createElement('span');
  toggleTrack.className = 'switch-track';
  toggleLabel.append(toggleInput, toggleTrack);
  actions.appendChild(toggleLabel);

  const removeBtn = document.createElement('button');
  removeBtn.textContent = 'Remove';
  removeBtn.addEventListener('click', async () => {
    if (!confirm(`Remove "${ext.name}"? This deletes it from Bold Browser (not from disk).`)) return;
    await window.boldInternal.removeExtension(ext.id);
    await loadExtensions();
  });
  actions.appendChild(removeBtn);

  card.append(icon, info, actions);
  return card;
}

async function loadExtensions() {
  const [settings, info] = await Promise.all([
    window.boldInternal.getSettings(),
    window.boldInternal.getAppInfo(),
  ]);
  document.documentElement.setAttribute('data-theme', settings.theme === 'dark' ? 'dark' : 'light');
  if (!info.extensionsSupported) {
    btnAddUnpacked.hidden = true;
    document.getElementById('extensionsDescription').textContent = 'Unpacked extensions are available on Windows.';
    return;
  }

  const extensions = await window.boldInternal.getExtensions();
  extList.innerHTML = '';

  if (extensions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ext-empty';
    empty.textContent = 'No extensions loaded yet. Click "Load unpacked extension…" to add one.';
    extList.appendChild(empty);
    return;
  }

  for (const ext of extensions) {
    extList.appendChild(renderExtension(ext));
  }
}

btnAddUnpacked.addEventListener('click', async () => {
  addStatus.textContent = 'Opening folder picker…';
  const result = await window.boldInternal.addUnpackedExtension();
  if (result.canceled) {
    addStatus.textContent = '';
    return;
  }
  if (result.ok) {
    addStatus.textContent = 'Extension loaded.';
  } else {
    addStatus.textContent = `Couldn't load that extension: ${result.error || 'unknown error'}`;
  }
  await loadExtensions();
});

loadExtensions();
