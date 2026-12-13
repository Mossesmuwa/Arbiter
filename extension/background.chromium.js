"use strict";

/*
 * Arbiter — Chromium MV3 service worker entry point.
 *
 * Chromium requires `background.service_worker` to be a single script, so this
 * file installs the `browser` shim and then loads the shared event-page code
 * (background.js) into the same worker scope.
 */

importScripts("shims.js");
importScripts("background.js");
