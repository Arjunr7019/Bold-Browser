'use strict';

const tabstrip = document.getElementById('tabsContainer');
const addressBar = document.getElementById('addressBar');
const btnBack = document.getElementById('btnBack');
const btnForward = document.getElementById('btnForward');
const btnReload = document.getElementById('btnReload');
const btnShields = document.getElementById('btnShields');
const btnSettings = document.getElementById('btnSettings');
const btnExtensions = document.getElementById('btnExtensions');
const extensionIcons = document.getElementById('extensionIcons');
const btnNewTab = document.getElementById('btnNewTab');
const btnNewIncognito = document.getElementById('btnNewIncognito');
const shieldsPanel = document.getElementById('shieldsPanel');
const shieldsHost = document.getElementById('shieldsHost');
const chkSiteEnabled = document.getElementById('chkSiteEnabled');
const shieldsStats = document.getElementById('shieldsStats');
const btnUpdateLists = document.getElementById('btnUpdateLists');
const shieldsUpdateStatus = document.getElementById('shieldsUpdateStatus');
const permissionPanel = document.getElementById('permissionPanel');
const permissionText = document.getElementById('permissionText');
const permissionRemember = document.getElementById('permissionRemember');
const btnPermissionAllow = document.getElementById('btnPermissionAllow');
const btnPermissionBlock = document.getElementById('btnPermissionBlock');

let latestState = { activeId: null, tabs: [] };

// CSS stacking cannot cover a tab's native WebContentsView. Reserve space
// through the main process, including a small gap for the panel shadow.
let lastPanelBottom = null;
function syncPanelBounds() {
  const visiblePanels = [shieldsPanel, permissionPanel].filter(panel => !panel.classList.contains('hidden'));
  const bottom = visiblePanels.length
    ? Math.ceil(Math.max(...visiblePanels.map(panel => panel.getBoundingClientRect().bottom)) + 16)
    : 0;
  if (bottom === lastPanelBottom) return;
  lastPanelBottom = bottom;
  window.boldBrowser.setPanelBottom(bottom);
}

const panelResizeObserver = new ResizeObserver(syncPanelBounds);
panelResizeObserver.observe(shieldsPanel);
panelResizeObserver.observe(permissionPanel);
window.addEventListener('resize', syncPanelBounds);
syncPanelBounds();

function applyTheme(theme) {
  const isDark = theme === 'dark';
  const selectedTheme = isDark ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', selectedTheme);
  // Keep a toolbar reload's bootstrap choice in sync with live theme changes.
  const url = new URL(window.location.href);
  if (url.searchParams.get('theme') !== selectedTheme) {
    url.searchParams.set('theme', selectedTheme);
    window.history.replaceState(null, '', url.href);
  }
  const brandMark = document.getElementById('brandMark');
  if (brandMark) brandMark.src = isDark ? 'assets/logo-mark-dark.png' : 'assets/logo-mark.png';
}

applyTheme(document.documentElement.getAttribute('data-theme'));
window.boldBrowser.getSettings().then((settings) => applyTheme(settings.theme));
window.boldBrowser.onSettingsUpdate(({ key, value }) => {
  if (key === 'theme') applyTheme(value);
});

function render(state) {
  latestState = state;
  tabstrip.innerHTML = '';
  for (const tab of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.id === state.activeId ? ' active' : '') +
      (tab.loading ? ' loading' : '') + (tab.private ? ' private' : '');
    el.title = tab.url;

    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    titleEl.textContent = tab.title || tab.url;

    const closeEl = document.createElement('span');
    closeEl.className = 'close-btn';
    closeEl.textContent = '\u00d7';
    closeEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      window.boldBrowser.closeTab(tab.id);
    });

    el.appendChild(titleEl);
    el.appendChild(closeEl);
    el.addEventListener('click', () => window.boldBrowser.activateTab(tab.id));
    tabstrip.appendChild(el);
  }

  const active = state.tabs.find((t) => t.id === state.activeId);
  if (active && document.activeElement !== addressBar) {
    addressBar.value = active.url;
  }
  btnBack.disabled = !(active && active.canGoBack);
  btnForward.disabled = !(active && active.canGoForward);
  btnReload.textContent = active && active.loading ? '\u2715' : '\u21bb';

  refreshShieldsIfOpen();
}

window.boldBrowser.onTabsUpdate(render);
window.boldBrowser.onFocusAddressBar(() => {
  addressBar.focus();
  addressBar.select();
});

btnNewTab.addEventListener('click', () => window.boldBrowser.newTab());
btnNewIncognito.addEventListener('click', () => window.boldBrowser.newIncognitoWindow());
btnSettings.addEventListener('click', () => window.boldBrowser.newTab('bold://settings'));
btnExtensions.addEventListener('click', () => window.boldBrowser.newTab('bold://extensions'));

btnBack.addEventListener('click', () => {
  if (latestState.activeId) window.boldBrowser.goBack(latestState.activeId);
});
btnForward.addEventListener('click', () => {
  if (latestState.activeId) window.boldBrowser.goForward(latestState.activeId);
});
btnReload.addEventListener('click', () => {
  const active = latestState.tabs.find((t) => t.id === latestState.activeId);
  if (!latestState.activeId) return;
  if (active && active.loading) window.boldBrowser.stop(latestState.activeId);
  else window.boldBrowser.reload(latestState.activeId);
});

addressBar.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && latestState.activeId) {
    window.boldBrowser.navigate(latestState.activeId, addressBar.value);
    addressBar.blur();
  }
});

btnShields.addEventListener('click', async () => {
  if (currentPermissionRequest) return;
  shieldsPanel.classList.toggle('hidden');
  const open = !shieldsPanel.classList.contains('hidden');
  btnShields.setAttribute('aria-expanded', String(open));
  syncPanelBounds();
  if (open) {
    chkSiteEnabled.focus();
    await refreshShieldsIfOpen();
  }
});

function closeShields() {
  shieldsPanel.classList.add('hidden');
  btnShields.setAttribute('aria-expanded', 'false');
  syncPanelBounds();
}

document.addEventListener('pointerdown', (event) => {
  if (!shieldsPanel.contains(event.target) && !btnShields.contains(event.target)) closeShields();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !shieldsPanel.classList.contains('hidden')) {
    closeShields();
    btnShields.focus();
  }
});

async function refreshShieldsIfOpen() {
  if (shieldsPanel.classList.contains('hidden')) return;
  const state = await window.boldBrowser.getAdBlockState();
  if (!state) return;
  shieldsHost.textContent = state.host || '(no site)';
  chkSiteEnabled.checked = state.siteEnabled;
  shieldsStats.textContent =
    `Blocked on this site: ${state.blockedOnSite} · Total this session: ${state.totalBlocked}`;
}

chkSiteEnabled.addEventListener('change', async () => {
  const active = latestState.tabs.find((t) => t.id === latestState.activeId);
  if (!active) return;
  const host = new URL(active.url).hostname;
  await window.boldBrowser.setSiteAdBlockEnabled(host, chkSiteEnabled.checked);
  window.boldBrowser.reload(active.id);
});

btnUpdateLists.addEventListener('click', async () => {
  shieldsUpdateStatus.textContent = 'Updating...';
  const result = await window.boldBrowser.updateFilterLists();
  shieldsUpdateStatus.textContent = result.ok
    ? 'Filter lists updated.'
    : `Update failed: ${result.error || 'unknown error'}`;
});

// --- Permission prompts (Phase 14) --------------------------------------
// A simple FIFO queue: if multiple permission requests arrive close
// together (rare, but possible with multiple tabs), show one at a time
// rather than clobbering the panel.
const permissionQueue = [];
let currentPermissionRequest = null;

window.boldBrowser.onPermissionRequest((req) => {
  permissionQueue.push(req);
  showNextPermissionPrompt();
});

window.boldBrowser.onPermissionCancelled((id) => {
  const queued = permissionQueue.findIndex((request) => request.id === id);
  if (queued >= 0) permissionQueue.splice(queued, 1);
  if (currentPermissionRequest?.id === id) {
    currentPermissionRequest = null;
    permissionPanel.classList.add('hidden');
    showNextPermissionPrompt();
    syncPanelBounds();
  }
});

function showNextPermissionPrompt() {
  if (currentPermissionRequest) return;
  btnShields.disabled = permissionQueue.length > 0;
  if (permissionQueue.length === 0) return;
  currentPermissionRequest = permissionQueue.shift();
  permissionText.textContent = `${currentPermissionRequest.origin} wants to ${currentPermissionRequest.label}.`;
  permissionRemember.checked = false;
  shieldsPanel.classList.add('hidden');
  btnShields.setAttribute('aria-expanded', 'false');
  btnShields.disabled = true;
  permissionPanel.classList.remove('hidden');
  syncPanelBounds();
  btnPermissionBlock.focus();
}

function respondToCurrentPermission(decision) {
  if (!currentPermissionRequest) return;
  window.boldBrowser.respondPermission(currentPermissionRequest.id, decision, permissionRemember.checked);
  currentPermissionRequest = null;
  permissionPanel.classList.add('hidden');
  showNextPermissionPrompt();
  syncPanelBounds();
}

btnPermissionAllow.addEventListener('click', () => respondToCurrentPermission('granted'));
btnPermissionBlock.addEventListener('click', () => respondToCurrentPermission('denied'));

// --- Extension icon strip -------------------------------------------
// Shows a small icon for each currently loaded+enabled extension that
// declares a popup (see extensions.js's popupUrlFor) — clicking opens
// that popup. Extensions with no declared popup, or not currently
// running (disabled/errored), aren't shown here; manage all of them at
// bold://extensions (the puzzle-piece button).
async function refreshExtensionIcons() {
  let extensions = [];
  try {
    extensions = await window.boldBrowser.getExtensions();
  } catch {
    return;
  }

  extensionIcons.innerHTML = '';
  for (const ext of extensions) {
    if (!ext.running || !ext.popupUrl) continue;

    const btn = document.createElement('button');
    btn.className = 'ext-icon-btn';
    btn.title = ext.name || 'Extension';
    if (ext.iconUrl) {
      const img = document.createElement('img');
      img.src = ext.iconUrl;
      img.alt = '';
      btn.appendChild(img);
    } else {
      btn.textContent = '🧩';
    }
    btn.addEventListener('click', () => window.boldBrowser.openExtensionPopup(ext.id));
    extensionIcons.appendChild(btn);
  }
}

refreshExtensionIcons();
window.boldBrowser.onExtensionsUpdate(refreshExtensionIcons);
