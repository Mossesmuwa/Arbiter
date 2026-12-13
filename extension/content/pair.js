"use strict";

/*
 * Pairing bridge for the local Arbiter control panel.
 *
 * Runs only on localhost/127.0.0.1 pages. The control panel posts a same-origin
 * `arbiter:pair` message; we verify the origin and port, forward the token to the
 * background, and acknowledge back to the panel. The token is never logged or
 * exposed to other pages.
 */
(() => {
  const hostname = (location.hostname || "").toLowerCase();
  if (hostname !== "127.0.0.1" && hostname !== "localhost") return;
  if (!/^https?:$/.test(location.protocol)) return;
  if (globalThis.__arbiterPairLoaded) return;
  globalThis.__arbiterPairLoaded = true;

  const VERSION = browser.runtime.getManifest().version;

  function post(payload) {
    const target = location.origin;
    if (target === "null") return;
    window.postMessage({ source: "arbiter-extension", ...payload }, target);
  }

  function announce() {
    post({ type: "arbiter:present", version: VERSION });
  }

  function ack(ok, error) {
    post({ type: "arbiter:pair:ack", ok: Boolean(ok), error: error || null, version: VERSION });
  }

  window.addEventListener("message", async (event) => {
    // The control panel posts to itself; reject iframes, other origins, and
    // untrusted shapes before touching the token.
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.source !== "arbiter-control") return;

    if (data.type === "arbiter:ping") {
      announce();
      return;
    }
    if (data.type !== "arbiter:pair") return;

    const token = typeof data.token === "string" ? data.token.trim() : "";
    const port = Number(data.port);
    if (!token) {
      ack(false, "The control panel did not include a token.");
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      ack(false, "Invalid service port.");
      return;
    }
    const originPort = location.port || (location.protocol === "https:" ? "443" : "80");
    if (String(port) !== originPort) {
      ack(false, "Pairing port does not match this control panel.");
      return;
    }

    try {
      const response = await browser.runtime.sendMessage({
        type: "pair",
        token,
        port,
        via: "control-panel",
      });
      if (response && response.ok) {
        ack(true, null);
      } else {
        ack(false, (response && (response.error || (response.data && response.data.error))) || "Pairing failed.");
      }
    } catch (error) {
      ack(false, String((error && error.message) || error || "Could not reach the extension background."));
    }
  });

  announce();
})();
