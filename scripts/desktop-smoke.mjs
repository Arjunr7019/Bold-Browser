import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const profile = await mkdtemp(join(tmpdir(), 'bold-tauri-smoke-'));
const favicon = await readFile(new URL('../frontend/assets/logo-mark.png', import.meta.url));
const requests = [];
const probeFixture = createServer((request, response) => {
  requests.push(request.url);
  response.writeHead(204).end();
});
const fixture = createServer((request, response) => {
  requests.push(request.url);
  if (request.url === '/tab-icon.png') {
    response.writeHead(200, { 'Content-Type': 'image/png' }).end(favicon);
    return;
  }
  if (request.url === '/favicon.ico') {
    response.writeHead(404).end();
    return;
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/bold-block-fixture.js' || request.url === '/bold-allow-fixture.js') {
    response.setHeader('Content-Type', 'application/javascript');
    response.end('document.body.dataset.scriptLoaded = "yes";');
    return;
  }
  if (request.url === '/filtered') {
    const probeOrigin = `http://127.0.0.1:${probeFixture.address().port}`;
    response.end(`<!doctype html><title>Filter fixture</title><div class="fixture-ad">Ad</div>
      <script src="/bold-block-fixture.js"></script><script src="/bold-allow-fixture.js"></script>
      <script>
        Promise.allSettled(['/blocked-probe', '/allowed-probe'].map((path) =>
          fetch('${probeOrigin}' + path, { method: 'HEAD', mode: 'no-cors' })
        )).then((results) => {
          setInterval(() => {
            if (getComputedStyle(document.querySelector('.fixture-ad')).display === 'none') {
              document.title = 'Cosmetic hidden, probes ' + results.map(({ status }) => status).join(', ');
            }
          }, 100);
        });
      </script>`);
    return;
  }
  if (request.url === '/download') {
    const text = 'Bold Browser download fixture';
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Disposition', 'attachment; filename="fixture.txt"');
    response.setHeader('Content-Length', text.length);
    response.end(text);
    return;
  }
  if (request.url === '/permission') {
    response.end(`<!doctype html><title>Permission fixture</title>
      <script>navigator.geolocation.getCurrentPosition(
        () => { document.title = 'Unexpected permission grant'; },
        () => { document.title = 'Permission denied'; }
      );</script>`);
    return;
  }
  if (request.url === '/javascript') {
    response.end("<!doctype html><title>JavaScript disabled</title><script>document.title = 'JavaScript enabled'</script>");
    return;
  }
  if (request.url === '/one') {
    response.setHeader('Set-Cookie', 'bold_test=normal; Path=/; SameSite=Lax');
  }
  const title = request.url === '/cookie' ? (request.headers.cookie || 'empty') : request.url;
  const iconLink = request.url === '/one' ? '<link rel="icon" href="/tab-icon.png">' : '';
  response.end(`<!doctype html><title>${title}</title>${iconLink}<h1>Bold Browser fixture</h1>`);
});
const portProbe = createSocketServer();
const launchMode = process.argv[2];
const npmCommand = launchMode === '--start' || launchMode === '--dev';
let child;
let log = '';
const connections = new Set();

async function until(check, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let error;
  while (Date.now() < end) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Bold Browser exited with code ${child.exitCode}\n${log}`);
    }
    try {
      const value = await check();
      if (value) return value;
    } catch (caught) {
      error = caught;
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`, { cause: error });
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  connections.add(socket);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const callback = pending.get(id);
    if (!callback) return;
    pending.delete(id);
    if (error) callback.reject(new Error(error.message));
    else callback.resolve(result);
  });
  socket.addEventListener('close', () => {
    for (const callback of pending.values()) callback.reject(new Error('DevTools connection closed'));
  });
  return async (expression) => {
    const id = ++next;
    const result = await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
        expression, awaitPromise: true, returnByValue: true,
      } }));
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ||
        result.exceptionDetails.exception?.value || result.exceptionDetails.text);
    }
    return result.result.value;
  };
}

try {
  fixture.listen(0, '127.0.0.1');
  probeFixture.listen(0, '127.0.0.1');
  portProbe.listen(0, '127.0.0.1');
  await Promise.all([once(fixture, 'listening'), once(probeFixture, 'listening'), once(portProbe, 'listening')]);
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const probeOrigin = `http://127.0.0.1:${probeFixture.address().port}`;
  const debugPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'profile.json'), JSON.stringify({
    settings: { homepage: `${origin}/one`, startupBehavior: 'homepage', downloadLocation: profile },
  }));
  const filler = Array.from({ length: 100 }, (_, index) => `||unused${index}.example^`).join('\n');
  await writeFile(join(profile, 'filters.json'), JSON.stringify([
    `[Adblock Plus 2.0]\n|${origin}/bold-block-fixture.js|$script\n|${probeOrigin}/blocked-probe|$xmlhttprequest\n##.fixture-ad\n${filler}`,
    `[Adblock Plus 2.0]\n${filler}`,
  ]));
  const extensionFolder = join(profile, 'test-extension');
  await mkdir(extensionFolder);
  await writeFile(join(extensionFolder, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Bold Test Extension', version: '1.0',
    action: { default_popup: 'popup.html' },
  }));
  await writeFile(join(extensionFolder, 'popup.html'), '<!doctype html><title>Test extension popup</title>');

  const executable = npmCommand ? process.execPath : (launchMode || 'src-tauri/target/debug/bold-browser.exe');
  const launchArgs = launchMode === '--start' ? [process.env.npm_execpath, 'start'] :
    launchMode === '--dev' ? [process.env.npm_execpath, 'run', 'dev', '--', '--no-watch'] : [];
  child = spawn(executable, launchArgs, {
    windowsHide: true,
    env: {
      ...process.env,
      BOLD_BROWSER_DATA_DIR: profile,
      BOLD_BROWSER_HIDDEN_TEST: '1',
      BOLD_BROWSER_TEST_EXTENSION: extensionFolder,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-debugging-address=127.0.0.1`,
    },
  });
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const chromeTargets = async () => {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return (await response.json()).filter(({ url }) => url.startsWith('http://tauri.localhost/'));
  };
  const target = await until(async () => (await chromeTargets())[0], 'the browser toolbar');
  const evaluate = await connect(target);
  const action = (name, args = {}) => evaluate(
    `window.__TAURI__.core.invoke('browser', ${JSON.stringify({ action: name, args })})`,
  );
  const tabs = () => action('tabs:get');
  const active = async () => {
    const state = await tabs();
    return state.tabs.find((tab) => tab.id === state.activeId);
  };
  await until(async () => (await active())?.title === '/one', 'the native page title');
  await until(() => evaluate("document.querySelector('#addressBar').value.endsWith('/one')"), 'the toolbar address');
  const activeFavicon = () => evaluate("document.querySelector('.tab.active .tab-favicon')?.naturalWidth ?? null");
  await until(() => activeFavicon(), 'the rendered tab favicon');
  const startingTab = await active();
  await action('nav:navigate', { id: startingTab.id, url: `${origin}/two` });
  await until(async () => (await active())?.title === '/two', 'address-bar navigation');
  await until(async () => (await activeFavicon()) === null, 'the previous favicon to clear');
  await action('nav:back', { id: startingTab.id });
  await until(async () => (await active())?.title === '/one', 'back navigation');
  await until(() => activeFavicon(), 'the restored tab favicon');
  await action('nav:forward', { id: startingTab.id });
  await until(async () => (await active())?.title === '/two', 'forward navigation');

  await action('tabs:pin', { id: startingTab.id, enabled: true });
  await action('tabs:mute', { id: startingTab.id, enabled: true });
  const duplicate = await action('tabs:duplicate', { id: startingTab.id });
  assert.equal((await active()).id, duplicate.id);
  await action('tabs:close', duplicate);
  await action('tabs:reopen');
  assert.equal((await active()).pinned, true);
  assert.equal((await active()).muted, true);

  await action('tabs:new', { url: 'BOLD://SETTINGS' });
  await until(() => evaluate(
    "document.querySelector('#internalPage')?.contentDocument?.querySelector('#homepage')?.value",
  ), 'the internal Settings page');
  assert.equal((await action('settings:set', { key: 'theme', value: 'dark' })).ok, true);
  await until(() => evaluate("document.documentElement.dataset.theme === 'dark'"), 'the live theme update');

  await action('bookmarks:add', { url: `${origin}/two`, title: 'Fixture two' });
  assert.equal((await action('bookmarks:get'))[0].title, 'Fixture two');
  assert.ok((await action('history:get')).some(({ url }) => url === `${origin}/two`));
  assert.equal((await action('extensions:add')).ok, true);
  const [extension] = await action('extensions:list');
  assert.equal(extension.name, 'Bold Test Extension');
  assert.equal(extension.enabled, true);
  assert.equal((await action('extensions:popup', { id: extension.id })).ok, true);
  await action('extensions:enable', { id: extension.id, enabled: false });
  assert.equal((await action('extensions:list'))[0].enabled, false);
  await action('extensions:enable', { id: extension.id, enabled: true });
  assert.equal((await action('extensions:list'))[0].enabled, true);
  await action('extensions:remove', { id: extension.id });
  assert.deepEqual(await action('extensions:list'), []);
  const info = await action('app:info');
  assert.match(info.tauriVersion, /^2\./);
  assert.notEqual(info.webViewVersion, 'Unavailable');

  const filtered = await action('tabs:new', { url: `${origin}/filtered` });
  await until(() => requests.includes('/bold-allow-fixture.js'), 'the allowed script');
  const filterResult = await until(async () => {
    const title = (await active())?.title;
    return title?.startsWith('Cosmetic hidden, probes ') && title;
  }, 'cosmetic filtering and cross-origin probe results');
  assert.equal(filterResult, 'Cosmetic hidden, probes rejected, fulfilled');
  assert.ok(!requests.includes('/bold-block-fixture.js'));
  assert.ok(!requests.includes('/blocked-probe'));
  assert.ok(requests.includes('/allowed-probe'));
  assert.equal((await action('adblock:state')).blockedOnSite, 2);
  await action('adblock:site', { host: '127.0.0.1', enabled: false });
  await until(
    () => requests.includes('/bold-block-fixture.js') && requests.includes('/blocked-probe'),
    'the script and probe loading with Shields disabled',
  );
  assert.equal((await active()).id, filtered.id);

  await action('nav:navigate', { id: filtered.id, url: `${origin}/download` });
  await until(async () => (await action('downloads:get')).some(({ state }) => state === 'completed'), 'a completed download')
    .catch(async (error) => {
      console.error('Download diagnostics', await action('downloads:get'), requests.includes('/download'));
      throw error;
    });
  assert.equal(await readFile(join(profile, 'fixture.txt'), 'utf8'), 'Bold Browser download fixture');
  assert.equal((await active()).loading, false);

  await action('tabs:new', { url: `${origin}/permission` });
  await until(() => evaluate("!document.querySelector('#permissionPanel').classList.contains('hidden')"),
    'the geolocation permission prompt');
  await evaluate("document.querySelector('#permissionRemember').checked = true; document.querySelector('#btnPermissionBlock').click()");
  await until(async () => (await active())?.title === 'Permission denied', 'the geolocation denial');
  assert.equal((await action('permissions:get'))[0].decision, 'denied');

  await action('settings:set', { key: 'javascriptEnabled', value: false });
  const javascriptTab = await action('tabs:new', { url: `${origin}/javascript` });
  await until(async () => (await active())?.title === 'JavaScript disabled', 'a webpage with scripting disabled');
  await action('settings:set', { key: 'javascriptEnabled', value: true });
  await action('nav:reload', javascriptTab);
  await until(async () => (await active())?.title === 'JavaScript enabled', 'a webpage with scripting restored');

  await action('tabs:new', { url: `${origin}/cookie` });
  await until(async () => (await active())?.title === 'bold_test=normal', 'normal-profile cookie reuse');
  await action('window:private');
  const privateTarget = await until(async () => (await chromeTargets()).find(({ id }) => id !== target.id),
    'the private window');
  const privateEval = await connect(privateTarget);
  const privateAction = (name, args = {}) => privateEval(
    `window.__TAURI__.core.invoke('browser', ${JSON.stringify({ action: name, args })})`,
  );
  await until(async () => (await privateAction('tabs:get')).incognito, 'private-window state');
  await privateAction('tabs:new', { url: `${origin}/cookie` });
  await until(async () => {
    const { tabs, activeId } = await privateAction('tabs:get');
    return tabs.find(({ id }) => id === activeId)?.title === 'empty';
  }, 'private cookie isolation');
  assert.deepEqual(await privateAction('history:get'), []);
  assert.deepEqual(await privateAction('extensions:list'), []);
  assert.equal((await action('data:clear', { cookies: true, cache: true })).ok, true);
  await action('tabs:new', { url: `${origin}/cookie` });
  await until(async () => (await active())?.title === 'empty', 'normal-profile cookie clearing');
  const [savedWindow, ...otherWindows] = JSON.parse(await readFile(join(profile, 'session.json'), 'utf8'));
  assert.ok(savedWindow.tabs.some(({ pinned, muted }) => pinned && muted));
  assert.deepEqual(otherWindows, []);

  const data = JSON.parse(await readFile(join(profile, 'profile.json'), 'utf8'));
  assert.equal(data.settings.theme, 'dark');
  assert.equal(data.bookmarks[0].title, 'Fixture two');
  console.log('Passed desktop smoke test for navigation, tab favicons, Settings, Shields, downloads, permissions, extensions, and private profiles.');
} catch (error) {
  console.error(log.trim());
  throw error;
} finally {
  for (const connection of connections) connection.close();
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit');
    if (npmCommand) {
      await promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill();
    }
    await exited;
  }
  fixture.close();
  probeFixture.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
