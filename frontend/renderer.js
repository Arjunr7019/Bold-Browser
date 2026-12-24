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
const btnMenu = document.getElementById('btnMenu');
const browserMenu = document.getElementById('browserMenu');
const tabMenu = document.getElementById('tabMenu');
const internalPage = document.getElementById('internalPage');
const errorPage = document.getElementById('errorPage');
const status = document.getElementById('browserStatus');

let latestState = { activeId: null, tabs: [] };
let localPageKey = '';
let statusTimer;

// Native website views have their own stacking order.
let lastPanelBottom = null;
function syncPanelBounds() {
  const visiblePanels = [shieldsPanel, permissionPanel, browserMenu, tabMenu]
    .filter(panel => !panel.classList.contains('hidden'));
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
panelResizeObserver.observe(browserMenu);
panelResizeObserver.observe(tabMenu);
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
  if (!internalPage.hidden && internalPage.contentDocument) {
    internalPage.contentDocument.documentElement?.setAttribute('data-theme', selectedTheme);
    const wordmark = internalPage.contentDocument.getElementById('wordmark');
    if (wordmark) wordmark.src = isDark ? 'logo-wordmark-dark.png' : 'logo-wordmark.png';
  }
}

function showStatus(message) {
  window.clearTimeout(statusTimer);
  status.textContent = message;
  status.hidden = false;
  statusTimer = window.setTimeout(() => { status.hidden = true; }, 5000);
}

window.addEventListener('bold-error', ({ detail }) => showStatus(detail));
window.boldBrowser.onError(showStatus);
applyTheme(document.documentElement.getAttribute('data-theme'));
window.boldBrowser.getSettings().then((settings) => applyTheme(settings.theme)).catch(showStatus);
window.boldBrowser.onSettingsUpdate(({ key, value }) => {
  if (key === 'theme') applyTheme(value);
});

function render(state) {
  latestState = state;
  tabstrip.innerHTML = '';
  for (const tab of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.id === state.activeId ? ' active' : '') +
      (tab.loading ? ' loading' : '') + (state.incognito ? ' private' : '');
    el.title = tab.url;
    el.tabIndex = 0;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', String(tab.id === state.activeId));

    if (tab.favicon) {
      const favicon = document.createElement('img');
      favicon.className = 'tab-favicon';
      favicon.alt = '';
      favicon.draggable = false;
      favicon.src = tab.favicon;
      el.appendChild(favicon);
    }

    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    const displayName = tab.page && tab.page !== 'blank' ? tab.page[0].toUpperCase() + tab.page.slice(1) : '';
    titleEl.textContent = (tab.pinned ? '📌 ' : '') + (tab.muted ? '🔇 ' : '') +
      (tab.title || displayName || (tab.page === 'blank' ? 'Blank tab' : tab.url));

    const closeEl = document.createElement('button');
    closeEl.className = 'close-btn';
    closeEl.setAttribute('aria-label', 'Close tab');
    closeEl.textContent = '\u00d7';
    closeEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      window.boldBrowser.closeTab(tab.id);
    });

    el.appendChild(titleEl);
    el.appendChild(closeEl);
    el.addEventListener('click', () => window.boldBrowser.activateTab(tab.id));
    el.addEventListener('keydown', (event) => {
      if (event.target === el && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        window.boldBrowser.activateTab(tab.id);
      }
    });
    el.addEventListener('auxclick', (event) => {
      if (event.button === 1) window.boldBrowser.closeTab(tab.id);
    });
    el.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openTabMenu(tab, event.clientX);
    });
    tabstrip.appendChild(el);
  }

  const active = state.tabs.find((t) => t.id === state.activeId);
  if (active && document.activeElement !== addressBar) {
    addressBar.value = active.url;
  }
  btnBack.disabled = !(active && active.canGoBack);
  btnForward.disabled = !(active && active.canGoForward);
  btnReload.textContent = active && active.loading ? '\u2715' : '\u21bb';
  const localPage = active?.page || '';
  const key = localPage ? `${active.id}:${localPage}` : '';
  if (key !== localPageKey) {
    localPageKey = key;
    const mainPages = ['settings', 'about', 'extensions'];
    const activityPages = ['history', 'bookmarks', 'downloads'];
    if (mainPages.includes(localPage)) internalPage.src = `internal/${localPage}.html`;
    else if (activityPages.includes(localPage)) internalPage.src = `internal/activity.html?page=${localPage}`;
    else internalPage.removeAttribute('src');
  }
  internalPage.hidden = !localPage || localPage === 'blank';
  errorPage.hidden = !active?.error;
  if (active?.error) document.getElementById('errorMessage').textContent = active.error;
  refreshShieldsIfOpen().catch(showStatus);
}

window.boldBrowser.onTabsUpdate(render).then(() => window.boldBrowser.tabs()).then(render).catch(showStatus);
internalPage.addEventListener('load', () => applyTheme(document.documentElement.dataset.theme));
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

const activeTab = () => latestState.tabs.find((tab) => tab.id === latestState.activeId);
const closeMenu = () => {
  browserMenu.classList.add('hidden');
  tabMenu.classList.add('hidden');
  btnMenu.setAttribute('aria-expanded', 'false');
  syncPanelBounds();
};

btnMenu.addEventListener('click', () => {
  const open = browserMenu.classList.contains('hidden');
  closeShields();
  closeMenu();
  if (open && !currentPermissionRequest) {
    browserMenu.classList.remove('hidden');
    btnMenu.setAttribute('aria-expanded', 'true');
    syncPanelBounds();
  }
});

const menuActions = {
  menuNewWindow: () => window.boldBrowser.newWindow(),
  menuPrivateWindow: () => window.boldBrowser.newIncognitoWindow(),
  menuReopenTab: () => window.boldBrowser.reopenClosedTab(),
  menuBookmark: async () => {
    const tab = activeTab();
    if (tab && !latestState.incognito && /^https?:/.test(tab.url)) {
      await window.boldBrowser.addBookmark(tab.url, tab.title || tab.url);
      showStatus('Bookmark saved');
    }
  },
};

for (const [id, handler] of Object.entries(menuActions)) {
  document.getElementById(id).addEventListener('click', () => { closeMenu(); handler(); });
}
browserMenu.querySelectorAll('[data-page]').forEach((button) => {
  button.addEventListener('click', () => { closeMenu(); window.boldBrowser.newTab(`bold://${button.dataset.page}`); });
});

function openTabMenu(tab, x) {
  if (currentPermissionRequest) return;
  closeShields();
  closeMenu();
  tabMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - 268))}px`;
  const pin = document.getElementById('tabPin');
  const mute = document.getElementById('tabMute');
  pin.textContent = tab.pinned ? 'Unpin tab' : 'Pin tab';
  mute.textContent = tab.muted ? 'Unmute tab' : 'Mute tab';
  document.getElementById('tabDuplicate').onclick = () => { closeMenu(); window.boldBrowser.duplicateTab(tab.id); };
  document.getElementById('tabClose').onclick = () => { closeMenu(); window.boldBrowser.closeTab(tab.id); };
  pin.onclick = () => { closeMenu(); window.boldBrowser.setPinned(tab.id, !tab.pinned); };
  mute.onclick = () => { closeMenu(); window.boldBrowser.setMuted(tab.id, !tab.muted); };
  tabMenu.classList.remove('hidden');
  syncPanelBounds();
}

document.getElementById('retryPage').addEventListener('click', () => {
  if (latestState.activeId) window.boldBrowser.reload(latestState.activeId);
});

btnShields.addEventListener('click', async () => {
  if (currentPermissionRequest) return;
  closeMenu();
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
  if (!browserMenu.contains(event.target) && !tabMenu.contains(event.target) && !btnMenu.contains(event.target)) closeMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !shieldsPanel.classList.contains('hidden')) {
    closeShields();
    btnShields.focus();
  }
  if (event.key === 'Escape') closeMenu();
});

async function refreshShieldsIfOpen() {
  if (shieldsPanel.classList.contains('hidden')) return;
  const state = await window.boldBrowser.getAdBlockState();
  if (!state) return;
  shieldsHost.textContent = state.host || '(no site)';
  chkSiteEnabled.checked = state.siteEnabled;
  chkSiteEnabled.disabled = !state.host || !state.enabled;
  shieldsStats.textContent = state.networkFiltering
    ? `Blocked on this site: ${state.blockedOnSite} · Total this session: ${state.totalBlocked}`
    : 'Page filtering is available in WebKit. Network filtering is available on Windows.';
}

chkSiteEnabled.addEventListener('change', async () => {
  const active = latestState.tabs.find((t) => t.id === latestState.activeId);
  if (!active) return;
  const host = new URL(active.url).hostname;
  await window.boldBrowser.setSiteAdBlockEnabled(host, chkSiteEnabled.checked);
  await refreshShieldsIfOpen();
});
window.setInterval(() => refreshShieldsIfOpen().catch(showStatus), 1500);

btnUpdateLists.addEventListener('click', async () => {
  shieldsUpdateStatus.textContent = 'Updating...';
  const result = await window.boldBrowser.updateFilterLists();
  shieldsUpdateStatus.textContent = result.ok
    ? 'Filter lists updated.'
    : `Update failed: ${result.error || 'unknown error'}`;
});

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
  const permission = currentPermissionRequest.permission.replaceAll('-', ' ');
  permissionText.textContent = `${currentPermissionRequest.origin} is requesting permission for ${permission}.`;
  closeMenu();
  window.focus();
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
