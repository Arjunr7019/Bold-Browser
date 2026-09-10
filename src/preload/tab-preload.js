'use strict';

// Preload for actual web-content tabs (the WebContentsView showing the
// visited page). Deliberately exposes NO native/Electron API to page
// content — contextIsolation + sandbox are on, and no contextBridge
// calls happen here. This is the enforcement point for "never expose
// unrestricted native filesystem/process APIs to arbitrary website
// JavaScript" (see the CEF sibling project's threat model, same rule).
//
// If a future milestone needs to pass anything from tab content into the
// browser process, add an explicit, narrow contextBridge.exposeInMainWorld
// call here with a minimal validated surface — never a generic passthrough.
