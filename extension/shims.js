/* Arbiter — cross-browser API shim.
 * Firefox exposes `browser` natively; Chromium exposes `chrome`.
 * This runs in content scripts (first), the popup/options pages and the
 * Chromium service worker, so the rest of the extension can keep using
 * `browser.*` everywhere.
 */
globalThis.browser = globalThis.browser ?? globalThis.chrome;
