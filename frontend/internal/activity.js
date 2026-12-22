'use strict';

const api = window.boldInternal;
const requested = new URL(location.href).searchParams.get('page');
const page = ['bookmarks', 'downloads', 'history'].includes(requested) ? requested : 'history';
const title = page[0].toUpperCase() + page.slice(1);
const heading = document.getElementById('heading');
const list = document.getElementById('activityList');
const status = document.getElementById('activityStatus');
const clear = document.getElementById('clearActivity');

heading.textContent = title;
document.title = `${title} — Bold Browser`;
clear.hidden = page !== 'history';

async function load() {
  const rows = await (page === 'history' ? api.getHistory() :
    page === 'bookmarks' ? api.getBookmarks() : api.getDownloads());
  list.replaceChildren();
  if (page === 'history') rows.reverse();
  status.textContent = rows.length ? '' : `No ${page === 'history' ? 'browsing history' : page} yet.`;
  for (const row of rows) {
    const item = document.createElement('li');
    const details = document.createElement('span');
    if (page === 'downloads') {
      const filename = document.createElement('strong');
      filename.textContent = row.filename;
      const amount = row.totalBytes > 0 ? ` · ${Math.min(100, Math.round(100 * row.receivedBytes / row.totalBytes))}%` : '';
      details.textContent = `${row.state}${amount} · ${row.path}`;
      item.append(filename, details);
    } else {
      const link = document.createElement('button');
      link.type = 'button';
      link.textContent = row.title || row.url;
      link.addEventListener('click', () => api.open(row.url));
      const date = new Date(row.visitedAt || row.addedAt);
      details.textContent = `${row.url}${Number.isNaN(date.valueOf()) ? '' : ` · ${date.toLocaleString()}`}`;
      item.append(link, details);
      if (page === 'bookmarks') {
        const remove = document.createElement('button');
        remove.textContent = 'Remove';
        remove.addEventListener('click', async () => { await api.removeBookmark(row.url); await refresh(); });
        item.append(remove);
      }
    }
    list.append(item);
  }
}

const refresh = () => load().catch((error) => { status.textContent = String(error); });
clear.addEventListener('click', async () => {
  if (confirm('Clear browsing history?')) {
    await api.clearHistory();
    await refresh();
  }
});

api.getSettings().then(({ theme }) => { document.documentElement.dataset.theme = theme; });
if (page === 'downloads') {
  const subscription = api.onDownloadUpdate(refresh);
  window.addEventListener('pagehide', () => subscription.then((unlisten) => unlisten?.()), { once: true });
}
refresh();
