'use strict';

// Parser-blocking head script: the main process supplies only the initial
// light/dark choice, so first paint never waits for the settings IPC reply.
(() => {
  const theme = new URLSearchParams(window.location.search).get('theme');
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
})();
