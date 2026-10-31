'use strict';

/**
 * Wires Electron's permission APIs to Bold Browser's own prompt UI
 * (rendered in the toolbar window, see renderer/permissionPrompt.js)
 * instead of any OS-native dialog, and to a per-profile PermissionStore
 * for remembered decisions (Phase 14).
 *
 * Electron permission-name -> spec category mapping used for the prompt
 * text: 'media' covers both camera and microphone (Electron doesn't
 * separate them at the permission-request layer; the request's
 * mediaTypes tells us which).
 */

const PROMPT_LABELS = {
  media: 'use your camera and/or microphone',
  'display-capture': 'share your screen',
  geolocation: 'know your location',
  notifications: 'show notifications',
  midi: 'access MIDI devices',
  midiSysex: 'access MIDI devices (including system exclusive messages)',
  clipboard: 'read your clipboard',
  'clipboard-read': 'read your clipboard',
  'clipboard-sanitized-write': 'write to your clipboard',
  fullscreen: 'enter fullscreen',
  pointerLock: 'lock your mouse pointer',
  openExternal: 'open an external application',
};

function labelFor(permission) {
  return PROMPT_LABELS[permission] || `use "${permission}"`;
}

/**
 * @param {import('electron').Session} ses
 * @param {import('./store').PermissionStore} permissionStore
 * @param {(origin: string, permission: string, label: string, requestingWebContents: import('electron').WebContents) => Promise<{decision: 'granted'|'denied', remember: boolean}>} promptUser
 *   Async function that shows the prompt (via IPC to the requesting tab's
 *   own window) and resolves with the user's decision + whether to
 *   remember it. Only called when there's no remembered decision.
 *   Fullscreen is a special case (see below) — auto-allowed rather than
 *   prompted, matching common browser behavior, since it's a
 *   rendering-visibility change, not a data-access grant.
 */
function attachPermissionsToSession(ses, permissionStore, promptUser) {
  ses.setPermissionRequestHandler(async (webContents, permission, callback, details) => {
    // Electron supplies no unique requesting-frame ID here. Only retain prompts
    // for a live main document; subframe URLs cannot identify a frame reliably.
    if (!webContents || webContents.isDestroyed() || details?.isMainFrame !== true) {
      callback(false);
      return;
    }
    const origin = safeOrigin(details.requestingUrl || webContents.getURL());

    // Fullscreen is not a privacy-sensitive permission in the same sense
    // as camera/mic/location/notifications — allow without a prompt,
    // consistent with how most browsers treat it.
    if (permission === 'fullscreen') {
      callback(true);
      return;
    }

    const remembered = permissionStore.get(origin, permission);
    if (remembered === 'granted') {
      callback(true);
      return;
    }
    if (remembered === 'denied') {
      callback(false);
      return;
    }

    try {
      const { decision, remember } = await promptUser(origin, permission, labelFor(permission), webContents);
      // Chromium has already cancelled requests belonging to destroyed contents.
      if (webContents.isDestroyed()) return;
      if (remember) permissionStore.remember(origin, permission, decision);
      callback(decision === 'granted');
    } catch {
      // Prompt UI failed/closed unexpectedly — fail closed.
      callback(false);
    }
  });

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const origin = safeOrigin(requestingOrigin);
    const remembered = permissionStore.get(origin, permission);
    return remembered === 'granted';
  });
}

function safeOrigin(urlOrOrigin) {
  try {
    return new URL(urlOrOrigin).origin;
  } catch {
    return urlOrOrigin || 'unknown-origin';
  }
}

module.exports = { attachPermissionsToSession, labelFor };
