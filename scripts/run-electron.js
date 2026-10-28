'use strict';

const { spawn } = require('node:child_process');
const electron = require('electron');

// Editor terminals can inherit Node mode from an Electron-based parent.
// Electron reads this before main.js runs, so clear it in the child env.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, process.argv.slice(2), {
  env,
  stdio: 'inherit',
  // This is the interactive GUI process. Windows' inherited hide flag
  // can suppress its first BrowserWindow even when show:true is set.
  windowsHide: false,
});
let closed = false;
child.once('error', error => {
  console.error('[electron] Failed to launch: ' + error.message);
  process.exitCode = 1;
});
child.once('close', (code, signal) => {
  closed = true;
  if (signal) console.error('[electron] Exited with signal ' + signal);
  process.exitCode = code ?? 1;
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!closed) child.kill(signal);
  });
}
