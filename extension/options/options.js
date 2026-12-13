"use strict";

/*
 * Arbiter options page.
 * Settings load over browser.runtime.sendMessage (with an `arbiter-ui` port
 * fallback), saves happen on form submit, and connection status refreshes in
 * the background while the page is visible.
 */
(() => {
  const api = typeof browser !== "undefined" ? browser : chrome;
  const $ = (id) => document.getElementById(id);

  const POLL_MS = 2500;

  const CONN_LABEL = {
    connected: "Connected",
    connecting: "Connecting",
    disconnected: "Offline",
    error: "Token rejected",
  };

  const ui = {
    connDot: $("connDot"),
    connText: $("connText"),
    openControlTop: $("openControlTop"),
    statusValue: $("statusValue"),
    statusServer: $("statusServer"),
    statusPaired: $("statusPaired"),
    statusErrorRow: $("statusErrorRow"),
    statusError: $("statusError"),
    pairForm: $("pairForm"),
    portInput: $("portInput"),
    tokenInput: $("tokenInput"),
    revealToken: $("revealToken"),
    pairSubmit: $("pairSubmit"),
    pairMsg: $("pairMsg"),
    pairSaved: $("pairSaved"),
    retryBtn: $("retryBtn"),
    openControl: $("openControl"),
    behaviourForm: $("behaviourForm"),
    autoSendResults: $("autoSendResults"),
    notify: $("notify"),
    autoTeach: $("autoTeach"),
    saveBehaviour: $("saveBehaviour"),
    behaviourMsg: $("behaviourMsg"),
    behaviourSaved: $("behaviourSaved"),
    promptForm: $("promptForm"),
    promptInput: $("promptInput"),
    promptCount: $("promptCount"),
    defaultPrompt: $("defaultPrompt"),
    savePrompt: $("savePrompt"),
    resetPrompt: $("resetPrompt"),
    promptMsg: $("promptMsg"),
    promptSaved: $("promptSaved"),
    aboutVersion: $("aboutVersion"),
    footVersion: $("footVersion"),
    serviceUrl: $("serviceUrl"),
    extensionId: $("extensionId"),
    openControlAbout: $("openControlAbout"),
    testNotify: $("testNotify"),
    shortcutsBtn: $("shortcutsBtn"),
    toast: $("toast"),
  };

  let settings = null;
  let defaultPrompt = "";
  let state = null;
  let port = null;
  let portSeq = 0;
  const portPending = new Map();
  let pollTimer = 0;
  let toastTimer = 0;
  let pairing = false;
  let loadAttempts = 0;
  let closed = false;
  const savedTimers = new Map();

  /* ------------------------------------------------------------------ */
  /* Transport                                                           */
  /* ------------------------------------------------------------------ */

  async function send(type, payload) {
    const viaRuntime = await sendViaRuntime(type, payload);
    if (viaRuntime && !(viaRuntime.ok === false && /^Unknown action/i.test(viaRuntime.error || ""))) {
      return viaRuntime;
    }
    return sendViaPort(type, payload);
  }

  async function sendViaRuntime(type, payload) {
    try {
      const response = await api.runtime.sendMessage(Object.assign({ type }, payload || {}));
      if (response && typeof response === "object" && typeof response.ok === "boolean") return response;
      return null;
    } catch {
      return null;
    }
  }

  function ensurePort() {
    if (port) return port;
    port = api.runtime.connect({ name: "arbiter-ui" });
    port.onMessage.addListener((message) => {
      if (!message || message.type !== "ack" || message.id == null) return;
      const entry = portPending.get(message.id);
      if (!entry) return;
      portPending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve({ ok: Boolean(message.ok), data: message.data || null, error: message.error || null });
    });
    port.onDisconnect.addListener(() => {
      port = null;
      for (const entry of portPending.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error: "Background disconnected." });
      }
      portPending.clear();
    });
    return port;
  }

  function sendViaPort(type, payload) {
    return new Promise((resolve) => {
      let channel;
      try {
        channel = ensurePort();
      } catch {
        resolve({ ok: false, error: "Background unavailable." });
        return;
      }
      const id = "options-" + (++portSeq).toString(36);
      const timer = setTimeout(() => {
        portPending.delete(id);
        resolve({ ok: false, error: "Timed out waiting for the background." });
      }, 9000);
      portPending.set(id, { resolve, timer });
      try {
        channel.postMessage(Object.assign({ type }, payload || {}, { id }));
      } catch {
        clearTimeout(timer);
        portPending.delete(id);
        resolve({ ok: false, error: "Background unavailable." });
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* UI helpers                                                          */
  /* ------------------------------------------------------------------ */

  function toast(message, kind) {
    ui.toast.textContent = message;
    ui.toast.className = "toast" + (kind ? " " + kind : "");
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toast.hidden = true;
    }, 3600);
  }

  function setBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.label) button.dataset.label = button.textContent;
      button.disabled = true;
      button.textContent = label || "Saving…";
    } else {
      button.disabled = false;
      if (button.dataset.label) button.textContent = button.dataset.label;
    }
  }

  function flashSaved(element) {
    if (!element) return;
    element.hidden = false;
    clearTimeout(savedTimers.get(element));
    savedTimers.set(
      element,
      setTimeout(() => {
        element.hidden = true;
      }, 2800),
    );
  }

  function showMessage(element, message, isError) {
    if (!element) return;
    element.textContent = message || "";
    element.hidden = !message;
    element.classList.toggle("ok", Boolean(message) && !isError);
  }

  function updateServiceUrl() {
    const port = Number(ui.portInput.value) || 17373;
    ui.serviceUrl.textContent = "http://127.0.0.1:" + port + "/";
  }

  function updatePromptCount() {
    const length = ui.promptInput.value.length;
    ui.promptCount.textContent = length + (length === 1 ? " character" : " characters");
  }

  /* ------------------------------------------------------------------ */
  /* Load + status                                                       */
  /* ------------------------------------------------------------------ */

  async function loadSettings() {
    const response = await send("settings.get");
    if (closed) return;
    if (!response.ok || !response.data) {
      loadAttempts += 1;
      if (loadAttempts <= 4) {
        setTimeout(() => void loadSettings(), 1200);
      } else {
        showMessage(ui.pairMsg, response.error || "Could not load settings from the background.", true);
      }
      return;
    }

    loadAttempts = 0;
    defaultPrompt = response.data.defaultAgentPrompt || "";
    ui.defaultPrompt.textContent = defaultPrompt;

    if (response.data.version) {
      ui.aboutVersion.textContent = "v" + response.data.version;
      ui.footVersion.textContent = "v" + response.data.version;
    }

    fillSettings(response.data.settings || {});
  }

  function fillSettings(next) {
    settings = next;

    if (document.activeElement !== ui.portInput) {
      ui.portInput.value = String(next.port || 17373);
    }
    if (document.activeElement !== ui.tokenInput) {
      ui.tokenInput.value = typeof next.token === "string" ? next.token : "";
    }
    if (document.activeElement !== ui.promptInput) {
      ui.promptInput.value =
        typeof next.agentPromptTemplate === "string" && next.agentPromptTemplate
          ? next.agentPromptTemplate
          : defaultPrompt;
    }

    ui.autoSendResults.checked = next.autoSendResults !== false;
    ui.notify.checked = next.notify !== false;
    ui.autoTeach.checked = next.autoTeach !== false;

    updatePromptCount();
    updateServiceUrl();
  }

  async function refreshState() {
    const response = await send("state.get");
    if (closed) return;
    if (response.ok && response.data && response.data.state) {
      state = response.data.state;
      renderStatus();
    }
  }

  function renderStatus() {
    const authError = state && state.authError ? state.authError : null;
    const conn = !state ? "connecting" : authError ? "error" : state.connection || "disconnected";
    const connected = conn === "connected";

    ui.connDot.setAttribute("data-conn", conn);
    const connLabel = CONN_LABEL[conn] || "Offline";
    if (ui.connText.textContent !== connLabel) ui.connText.textContent = connLabel;
    ui.connText.title = state && state.server ? String(state.server.hostname || "local") : "Arbiter connection";

    ui.statusValue.textContent = connected
      ? "Connected to local service"
      : conn === "connecting"
        ? "Connecting…"
        : authError
          ? "Token rejected"
          : "Offline";
    ui.statusValue.classList.toggle("ok", connected);
    ui.statusValue.classList.toggle("bad", conn === "error" || conn === "disconnected");

    ui.statusServer.textContent =
      state && state.server
        ? [state.server.hostname || "local", state.server.version ? "v" + state.server.version : "", state.server.platform || "win32"]
            .filter(Boolean)
            .join(" · ")
        : "—";

    ui.statusPaired.textContent = state
      ? state.pairedAt
        ? "Paired " + new Date(state.pairedAt).toLocaleString()
        : state.settings && state.settings.hasToken
          ? "Token stored"
          : "Not yet"
      : "—";

    const problem = authError
      ? authError.message || "The service rejected this token."
      : state && conn !== "connected"
        ? state.lastError || ""
        : "";
    ui.statusErrorRow.hidden = !problem;
    ui.statusError.textContent = problem;

    if (state && state.version) {
      ui.aboutVersion.textContent = "v" + state.version;
      ui.footVersion.textContent = "v" + state.version;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  async function handlePair(event) {
    event.preventDefault();
    if (pairing) return;

    const token = ui.tokenInput.value.trim();
    const port = Number(ui.portInput.value);

    if (!token) {
      showMessage(ui.pairMsg, "Paste the pairing token from the control panel first.", true);
      ui.tokenInput.focus();
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      showMessage(ui.pairMsg, "The port must be a whole number between 1 and 65535.", true);
      ui.portInput.focus();
      return;
    }

    pairing = true;
    showMessage(ui.pairMsg, "");
    setBusy(ui.pairSubmit, true, "Pairing…");
    const response = await send("pair", { token, port });
    pairing = false;
    setBusy(ui.pairSubmit, false);

    if (!response.ok) {
      showMessage(ui.pairMsg, response.error || "Pairing failed. Check the token and port.", true);
      return;
    }

    if (settings) {
      settings = Object.assign({}, settings, { port, token, hasToken: true });
    }
    flashSaved(ui.pairSaved);
    toast("Paired. Reconnecting to 127.0.0.1:" + port + "…", "success");
    void refreshState();
  }

  async function savePatch(patch, options) {
    setBusy(options.button, true, "Saving…");
    const response = await send("settings.set", { patch });
    setBusy(options.button, false);

    if (!response.ok) {
      const message = response.error || "Could not save the setting.";
      showMessage(options.messageEl, message, true);
      return false;
    }

    const next = response.data && (response.data.public || response.data.settings);
    if (next) {
      settings = Object.assign({}, settings || {}, next);
    }

    showMessage(options.messageEl, "");
    flashSaved(options.savedEl);
    toast(options.success, "success");
    void refreshState();
    return true;
  }

  function handleBehaviour(event) {
    event.preventDefault();
    void savePatch(
      {
        autoSendResults: ui.autoSendResults.checked,
        notify: ui.notify.checked,
        autoTeach: ui.autoTeach.checked,
      },
      {
        button: ui.saveBehaviour,
        messageEl: ui.behaviourMsg,
        savedEl: ui.behaviourSaved,
        success: "Behaviour saved.",
      },
    );
  }

  function handlePrompt(event) {
    event.preventDefault();
    const value = ui.promptInput.value.trim();
    if (!value) {
      showMessage(ui.promptMsg, "The agent prompt cannot be empty. Reset to the default if you want the stock text.", true);
      ui.promptInput.focus();
      return;
    }
    void savePatch(
      { agentPromptTemplate: ui.promptInput.value },
      {
        button: ui.savePrompt,
        messageEl: ui.promptMsg,
        savedEl: ui.promptSaved,
        success: "Agent prompt saved.",
      },
    );
  }

  async function openControl() {
    const response = await send("open.control");
    if (!response.ok) {
      toast(response.error || "Could not open the control panel.", "error");
      return;
    }
    if (response.data && response.data.ok === false) {
      toast(response.data.error || "Could not open the control panel.", "error");
    }
  }

  async function retryConnection() {
    setBusy(ui.retryBtn, true, "Retrying…");
    const response = await send("retry");
    setBusy(ui.retryBtn, false);
    toast(response.ok ? "Reconnecting…" : response.error || "Could not reconnect.", response.ok ? "success" : "error");
    void refreshState();
  }

  async function testNotification() {
    setBusy(ui.testNotify, true, "Sending…");
    const response = await send("notifications.test");
    setBusy(ui.testNotify, false);
    toast(
      response.ok ? "Test notification sent." : response.error || "Notifications failed.",
      response.ok ? "success" : "error",
    );
  }

  function openShortcuts() {
    if (api.commands && typeof api.commands.openShortcutSettings === "function") {
      api.commands.openShortcutSettings().catch(() => {
        toast("Open about:addons → gear → Manage Extension Shortcuts.", "info");
      });
      return;
    }
    toast("Open about:addons → gear → Manage Extension Shortcuts.", "info");
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  function wire() {
    ui.pairForm.addEventListener("submit", (event) => void handlePair(event));
    ui.behaviourForm.addEventListener("submit", handleBehaviour);
    ui.promptForm.addEventListener("submit", handlePrompt);

    ui.portInput.addEventListener("input", updateServiceUrl);
    ui.promptInput.addEventListener("input", updatePromptCount);

    ui.revealToken.addEventListener("click", () => {
      const show = ui.tokenInput.type === "password";
      ui.tokenInput.type = show ? "text" : "password";
      ui.revealToken.textContent = show ? "Hide" : "Show";
      ui.revealToken.setAttribute("aria-pressed", show ? "true" : "false");
      ui.revealToken.setAttribute("aria-label", show ? "Hide pairing token" : "Show pairing token");
    });

    ui.resetPrompt.addEventListener("click", () => {
      if (!defaultPrompt) {
        toast("The default prompt is not loaded yet.", "error");
        return;
      }
      ui.promptInput.value = defaultPrompt;
      updatePromptCount();
      showMessage(ui.promptMsg, "Default prompt loaded. Save to apply it.", false);
      ui.promptInput.focus();
    });

    ui.retryBtn.addEventListener("click", () => void retryConnection());
    ui.openControl.addEventListener("click", () => void openControl());
    ui.openControlTop.addEventListener("click", () => void openControl());
    ui.openControlAbout.addEventListener("click", () => void openControl());
    ui.testNotify.addEventListener("click", () => void testNotification());
    ui.shortcutsBtn.addEventListener("click", openShortcuts);

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void refreshState();
    });

    window.addEventListener("pagehide", shutdown, { once: true });
    window.addEventListener("unload", shutdown, { once: true });
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearTimeout(toastTimer);
    for (const timer of savedTimers.values()) clearTimeout(timer);
    savedTimers.clear();
    if (port) {
      try {
        port.disconnect();
      } catch {
        /* already closed */
      }
      port = null;
    }
  }

  function init() {
    const manifest = typeof api.runtime.getManifest === "function" ? api.runtime.getManifest() : null;
    if (manifest) {
      ui.aboutVersion.textContent = "v" + manifest.version;
      ui.footVersion.textContent = "v" + manifest.version;
    }
    ui.extensionId.textContent = api.runtime.id || "—";
    updateServiceUrl();
    wire();
    void loadSettings();
    void refreshState();
    pollTimer = setInterval(() => {
      if (!closed && !document.hidden) void refreshState();
    }, POLL_MS);
  }

  init();
})();
