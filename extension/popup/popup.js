"use strict";

/*
 * Arbiter popup.
 * Polls the background every 1.2s over browser.runtime.sendMessage, with a
 * long-lived `arbiter-ui` port as a compatibility fallback for backgrounds
 * that only answer actions over the port.
 */
(() => {
  const api = typeof browser !== "undefined" ? browser : chrome;
  const $ = (id) => document.getElementById(id);

  const POLL_MS = 1200;
  const EXTENSION_ENABLED_KEY = "arbiter.extensionEnabled";
  const TERMINAL = new Set(["done", "error", "denied", "cancelled"]);
  const RUNNING = new Set(["submitting", "queued", "approved", "running"]);

  const STATUS_LABEL = {
    submitting: "Submitting",
    queued: "Queued",
    awaiting_approval: "Awaiting approval",
    approved: "Approved",
    running: "Running",
    done: "Done",
    error: "Failed",
    denied: "Denied",
    cancelled: "Cancelled",
  };

  const CONN_LABEL = {
    connected: "Connected",
    connecting: "Connecting",
    disconnected: "Offline",
    error: "Token rejected",
  };

  const ui = {
    activationTitle: $("activationTitle"),
    activationHint: $("activationHint"),
    activationToggle: $("activationToggle"),
    teachCard: $("teachCard"),
    teachBtn: $("teachBtn"),
    connPill: $("connPill"),
    connDot: $("connDot"),
    connText: $("connText"),
    loadingCard: $("loadingCard"),
    pairCard: $("pairCard"),
    pairTitle: $("pairTitle"),
    pairForm: $("pairForm"),
    pairToken: $("pairToken"),
    pairReveal: $("pairReveal"),
    pairPort: $("pairPort"),
    pairError: $("pairError"),
    pairSubmit: $("pairSubmit"),
    pairControl: $("pairControl"),
    offlineCard: $("offlineCard"),
    offlineDot: $("offlineDot"),
    offlineTitle: $("offlineTitle"),
    offlineText: $("offlineText"),
    retryBtn: $("retryBtn"),
    offlineControl: $("offlineControl"),
    serverLine: $("serverLine"),
    serverText: $("serverText"),
    serverPort: $("serverPort"),
    stats: $("stats"),
    statApprovals: $("statApprovals"),
    statRuns: $("statRuns"),
    statTerminals: $("statTerminals"),
    emergencyNotice: $("emergencyNotice"),
    emergencyReason: $("emergencyReason"),
    approvalGroup: $("approvalGroup"),
    approvalCount: $("approvalCount"),
    approvalStatus: $("approvalStatus"),
    approvalList: $("approvalList"),
    approvalMore: $("approvalMore"),
    runGroup: $("runGroup"),
    runCount: $("runCount"),
    runList: $("runList"),
    emptyState: $("emptyState"),
    emptyText: $("emptyText"),
    emergencyWrap: $("emergencyWrap"),
    emergencyBtn: $("emergencyBtn"),
    openControl: $("openControl"),
    openSettings: $("openSettings"),
    versionText: $("versionText"),
    toast: $("toast"),
  };

  let state = null;
  let extensionEnabled = false;
  let port = null;
  let portSeq = 0;
  const portPending = new Map();
  let pollTimer = 0;
  let tickTimer = 0;
  let toastTimer = 0;
  let pairing = false;
  let portEdited = false;
  let pairKey = "";
  let listsKey = "";
  let announcedApprovals = -1;
  let closed = false;
  const decisions = new Set();
  const stopping = new Set();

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
      const id = "popup-" + (++portSeq).toString(36);
      const timer = setTimeout(() => {
        portPending.delete(id);
        resolve({ ok: false, error: "Timed out waiting for the background." });
      }, 8000);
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
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = String(text);
    return element;
  }

  function fmtAgo(timestamp) {
    if (!timestamp) return "";
    const diff = Math.max(0, Date.now() - Number(timestamp));
    if (diff < 5000) return "just now";
    if (diff < 60000) return Math.floor(diff / 1000) + "s ago";
    if (diff < 3600000) return Math.floor(diff / 60000) + "m ago";
    return Math.floor(diff / 3600000) + "h ago";
  }

  function fmtElapsed(startedAt) {
    const start = Number(startedAt);
    if (!Number.isFinite(start) || start <= 0) return "0s";
    const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
    if (seconds < 60) return seconds + "s";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s";
    return Math.floor(minutes / 60) + "h " + String(minutes % 60).padStart(2, "0") + "m";
  }

  function toast(message, kind) {
    ui.toast.textContent = message;
    ui.toast.className = "toast" + (kind ? " " + kind : "");
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toast.hidden = true;
    }, 3400);
  }

  function setPairBusy(busy) {
    pairing = busy;
    ui.pairSubmit.disabled = busy;
    ui.pairToken.disabled = busy;
    ui.pairPort.disabled = busy;
    ui.pairSubmit.textContent = busy ? "Pairing…" : "Pair";
  }

  function setPairError(message) {
    ui.pairError.textContent = message || "";
    ui.pairError.hidden = !message;
  }

  function servicePort() {
    if (state && Number(state.port)) return Number(state.port);
    if (state && state.settings && Number(state.settings.port)) return Number(state.settings.port);
    return 17373;
  }

  function emergencyEngaged() {
    return Boolean(state && state.emergency && state.emergency.engaged);
  }

  /* ------------------------------------------------------------------ */
  /* Render                                                              */
  /* ------------------------------------------------------------------ */

  function render() {
    renderActivation();
    const hasState = Boolean(state);
    const hasToken = Boolean(state && state.settings && state.settings.hasToken);
    const authError = state && state.authError ? state.authError : null;
    const connected = Boolean(state && state.connection === "connected" && !authError);
    const conn = !hasState ? "connecting" : authError ? "error" : state.connection || "disconnected";
    const port = servicePort();

    ui.loadingCard.hidden = hasState;
    ui.connDot.setAttribute("data-conn", conn);
    if (ui.connText.textContent !== (CONN_LABEL[conn] || "Offline")) ui.connText.textContent = CONN_LABEL[conn] || "Offline";
    ui.connPill.title = state && state.server ? String(state.server.hostname || "Local service") : "Arbiter connection";

    renderPairing(hasState, hasToken, authError, port);
    renderOffline(hasState, hasToken, authError, port);
    renderServer(connected, port);
    renderStats(connected);
    renderEmergency(hasToken);
    renderLists(connected);
    renderEmpty(connected);
    renderFooter();
    updateElapsed();
  }

  function renderActivation() {
    ui.activationToggle.setAttribute("aria-checked", extensionEnabled ? "true" : "false");
    ui.activationToggle.setAttribute(
      "aria-label",
      extensionEnabled ? "Disable Arbiter on chat pages" : "Enable Arbiter on chat pages",
    );
    ui.activationTitle.textContent = extensionEnabled ? "Arbiter is on" : "Arbiter is off";
    ui.activationHint.textContent = extensionEnabled
      ? "Enabled on pages you open or reload. Reload open pages to activate it."
      : "Disabled on pages you open or reload. Reload open pages to hide the HUD.";
    ui.teachCard.hidden = !extensionEnabled;
    ui.teachBtn.disabled = !extensionEnabled;
  }

  function renderPairing(hasState, hasToken, authError, port) {
    const needsPairing = hasState && (!hasToken || authError);
    ui.pairCard.hidden = !needsPairing;
    if (!needsPairing) return;

    if (authError && authError.code === "bad-token") {
      ui.pairTitle.textContent = "Re-pair this browser";
    } else {
      ui.pairTitle.textContent = "Pair this browser";
    }
    if (!portEdited && document.activeElement !== ui.pairPort) {
      ui.pairPort.value = String(port);
    }

    // Only refresh the inline message when the pairing/auth situation changes,
    // so a local validation error is not wiped by the 1.2s poll.
    const nextKey = [hasToken, authError ? authError.code || "" : "", authError ? authError.message || "" : ""].join("|");
    if (nextKey !== pairKey) {
      pairKey = nextKey;
      setPairError(authError ? authError.message || "The service rejected this token." : "");
    }
  }

  function renderOffline(hasState, hasToken, authError, port) {
    const show = hasState && hasToken && !authError && state.connection !== "connected";
    ui.offlineCard.hidden = !show;
    if (!show) return;
    const connecting = state.connection === "connecting";
    ui.offlineDot.setAttribute("data-conn", connecting ? "connecting" : "disconnected");
    ui.offlineTitle.textContent = connecting ? "Connecting to Arbiter…" : "Arbiter is offline";
    ui.offlineText.textContent = connecting
      ? "Waiting for the local service on 127.0.0.1:" + port + "."
      : state.lastError || "Nothing is listening on 127.0.0.1:" + port + ". Start Arbiter, then retry.";
  }

  function renderServer(connected, port) {
    const server = connected && state ? state.server : null;
    ui.serverLine.hidden = !server;
    if (!server) return;
    const version = server.version ? "v" + server.version : "";
    ui.serverText.textContent = [server.name || "Arbiter", version, server.platform || "win32"]
      .filter(Boolean)
      .join(" · ");
    ui.serverText.title = server.hostname ? "Host: " + server.hostname : "";
    ui.serverPort.textContent = "127.0.0.1:" + port;
  }

  function renderStats(connected) {
    ui.stats.hidden = !connected;
    if (!connected) return;
    const approvals = Array.isArray(state.approvals) ? state.approvals.length : 0;
    const runs = Array.isArray(state.runs) ? state.runs.filter((run) => RUNNING.has(run.status)).length : 0;
    const terminals = Array.isArray(state.terminals) ? state.terminals.length : null;

    ui.statApprovals.textContent = String(approvals);
    ui.statApprovals.classList.toggle("attention", approvals > 0);
    ui.statRuns.textContent = String(runs);
    ui.statTerminals.textContent = terminals == null ? "—" : String(terminals);
    ui.statTerminals.title =
      terminals == null ? "This service version does not report terminals" : terminals + (terminals === 1 ? " terminal" : " terminals");
  }

  function renderEmergency(hasToken) {
    const engaged = emergencyEngaged();
    const visible = Boolean(hasToken && (emergencyEngaged() || (state && state.connection === "connected")));
    ui.emergencyWrap.hidden = !visible;
    ui.emergencyNotice.hidden = !engaged;
    ui.emergencyReason.textContent = engaged
      ? state.emergency.reason || "All execution is blocked until you reset."
      : "";
    ui.emergencyBtn.textContent = engaged ? "Reset emergency stop" : "Emergency stop";
    ui.emergencyBtn.classList.toggle("reset", engaged);
  }

  function renderLists(connected) {
    const approvals = connected && state && Array.isArray(state.approvals) ? state.approvals.slice() : [];
    approvals.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));

    const runs = connected && state && Array.isArray(state.runs) ? state.runs.filter((run) => !TERMINAL.has(run.status)) : [];

    const key = [
      approvals.map((a) => a.approvalId + ":" + (a.risk ? a.risk.level : "")).join(","),
      runs.map((r) => r.requestId + ":" + r.status + ":" + (r.cancelRequested ? 1 : 0)).join(","),
      [...decisions].join(","),
      [...stopping].join(","),
    ].join("|");

    if (key === listsKey) return;
    listsKey = key;

    for (const id of [...stopping]) {
      if (!runs.some((run) => run.requestId === id)) stopping.delete(id);
    }

    const previousCount = Number(announcedApprovals);
    const focused = document.activeElement;
    const focusedApproval = focused && ui.approvalList.contains(focused)
      ? focused.closest("[data-approval-id]")?.dataset.approvalId || ""
      : "";
    const focusedAction = focusedApproval ? focused.dataset.act || "" : "";

    ui.approvalList.replaceChildren();
    ui.approvalGroup.hidden = approvals.length === 0;
    ui.approvalCount.textContent = String(approvals.length);
    ui.approvalMore.hidden = false;
    ui.approvalMore.textContent =
      approvals.length > 3 ? "View all " + approvals.length + " in control panel" : "Open control panel";
    for (const approval of approvals.slice(0, 3)) {
      ui.approvalList.appendChild(approvalCard(approval));
    }

    if (approvals.length !== previousCount) {
      announcedApprovals = approvals.length;
      ui.approvalStatus.textContent = approvals.length
        ? approvals.length + (approvals.length === 1 ? " approval waiting." : " approvals waiting.")
        : "No approvals waiting.";
    }
    if (focusedApproval) {
      const card = [...ui.approvalList.querySelectorAll("[data-approval-id]")]
        .find((el) => el.dataset.approvalId === focusedApproval);
      const target = card?.querySelector(`[data-act="${focusedAction}"]`) || ui.approvalMore;
      target?.focus({ preventScroll: true });
    }

    ui.runList.replaceChildren();
    ui.runGroup.hidden = runs.length === 0;
    ui.runCount.textContent = runs.length ? runs.length + " active" : "";
    for (const run of runs.slice(0, 4)) {
      ui.runList.appendChild(runCard(run));
    }
  }

  function approvalCard(approval) {
    const card = node("article", "card approval");
    card.dataset.approvalId = approval.approvalId || "";

    const top = node("div", "approval-top");
    const level = approval.risk && approval.risk.level ? String(approval.risk.level) : "medium";
    const risk = node("span", "risk", level + " risk");
    risk.dataset.level = level;
    risk.title = approval.risk && Array.isArray(approval.risk.reasons) ? approval.risk.reasons.join(" · ") : "";
    top.append(risk, node("span", "muted-xs", fmtAgo(approval.createdAt)));
    card.append(top);

    const isFile = approval.kind && approval.kind !== "exec";
    const command = isFile
      ? [approval.path, approval.targetPath ? "→ " + approval.targetPath : ""].filter(Boolean).join("\n")
      : approval.command || "";

    const snippet = node("pre", "cmd", command || approval.title || "Action");
    snippet.tabIndex = 0;
    card.append(snippet);

    const chips = node("div", "chips");
    if (isFile) chips.append(node("span", "chip cyan", "filesystem"));
    if (approval.runtime) chips.append(node("span", "chip", approval.runtime));
    if (approval.cwd) {
      const cwd = node("span", "chip mono", approval.cwd);
      cwd.title = approval.cwd;
      chips.append(cwd);
    }
    if (approval.risk && approval.risk.readOnly) chips.append(node("span", "chip", "read-only"));
    if (chips.childElementCount) card.append(chips);

    if (approval.reason) {
      const reason = node("p", "reason", approval.reason);
      reason.title = approval.reason;
      card.append(reason);
    }

    const busy = decisions.has(approval.approvalId);
    const actions = node("div", "approval-actions");
    const approve = node("button", "btn primary small approve", "Approve once");
    approve.type = "button";
    approve.dataset.act = "approve";
    approve.disabled = busy;
    const session = node("button", "btn ghost small", "For 12h");
    session.type = "button";
    session.dataset.act = "session";
    session.disabled = busy;
    session.title = "Approve this exact command or file target for up to 12 hours; restarting Arbiter clears it";
    session.setAttribute("aria-label", "Approve this exact command or file target for up to 12 hours; restarting Arbiter clears it");
    const deny = node("button", "btn deny small", "Deny");
    deny.type = "button";
    deny.dataset.act = "deny";
    deny.disabled = busy;
    actions.append(approve, session, deny);
    card.append(actions);

    if (busy) card.append(node("p", "busy-note", "Sending decision…"));

    return card;
  }

  function runCard(run) {
    const card = node("article", "card run");

    const head = node("div", "run-head");
    head.append(node("span", "run-runtime", run.runtime || "command"));
    const status = node("span", "status", STATUS_LABEL[run.status] || run.status || "Running");
    status.dataset.status = run.status || "running";
    head.append(status);

    if (run.startedAt) {
      const elapsed = node("span", "elapsed", fmtElapsed(run.startedAt));
      elapsed.dataset.start = String(run.startedAt);
      head.append(elapsed);
    }

    head.append(node("span", "spacer"));

    const isStopping = stopping.has(run.requestId) || Boolean(run.cancelRequested);
    const stop = node("button", "btn stop", isStopping ? "Stopping…" : "Stop");
    stop.type = "button";
    stop.dataset.stop = run.requestId || "";
    stop.disabled = isStopping;
    stop.setAttribute("aria-label", "Stop command: " + (run.command || run.runtime || "run"));
    head.append(stop);
    card.append(head);

    card.append(node("pre", "cmd", run.command || ""));

    return card;
  }

  function renderEmpty(connected) {
    const approvals = connected && state && Array.isArray(state.approvals) ? state.approvals.length : 0;
    const runs =
      connected && state && Array.isArray(state.runs)
        ? state.runs.filter((run) => !TERMINAL.has(run.status)).length
        : 0;
    const show = Boolean(connected && approvals === 0 && runs === 0);
    ui.emptyState.hidden = !show;
    if (!show) return;
    ui.emptyText.textContent = emergencyEngaged()
      ? "Execution is blocked. Reset the emergency stop to allow new commands."
      : "All clear. Nothing is waiting for approval.";
  }

  function renderFooter() {
    const manifest = typeof api.runtime.getManifest === "function" ? api.runtime.getManifest() : null;
    const version = (state && state.version) || (manifest && manifest.version) || "0.1.0";
    ui.versionText.textContent = "v" + version;
  }

  function updateElapsed() {
    for (const element of ui.runList.querySelectorAll(".elapsed[data-start]")) {
      element.textContent = fmtElapsed(Number(element.dataset.start));
    }
  }

  /* ------------------------------------------------------------------ */
  /* Data                                                                */
  /* ------------------------------------------------------------------ */

  async function poll() {
    if (closed) return;
    const response = await send("state.get");
    if (closed) return;
    if (response.ok && response.data && response.data.state) {
      state = response.data.state;
      render();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  async function handlePair(event) {
    event.preventDefault();
    if (pairing) return;

    const token = ui.pairToken.value.trim();
    const port = Number(ui.pairPort.value);
    if (!token) {
      setPairError("Paste the pairing token from the control panel first.");
      ui.pairToken.focus();
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setPairError("The port must be a whole number between 1 and 65535.");
      ui.pairPort.focus();
      return;
    }

    setPairError("");
    setPairBusy(true);
    const response = await send("pair", { token, port });
    setPairBusy(false);

    if (!response.ok) {
      setPairError(response.error || "Pairing failed. Check the token and port.");
      return;
    }

    ui.pairToken.value = "";
    portEdited = false;
    toast("Paired. Connecting to 127.0.0.1:" + port + "…", "success");
    void poll();
  }

  async function decide(approvalId, decision, scope) {
    if (!approvalId || decisions.has(approvalId)) return;
    decisions.add(approvalId);
    listsKey = "";
    render();
    const response = await send("approval.decision", { approvalId, decision, scope });
    decisions.delete(approvalId);
    listsKey = "";
    if (!response.ok) {
      toast(response.error || "Could not send the decision.", "error");
    } else if (decision === "deny") {
      toast("Denied. Nothing was executed.", "success");
    } else {
      toast(scope === "session" ? "Approved for this session." : "Approved once.", "success");
    }
    render();
    void poll();
  }

  async function stopRun(requestId) {
    if (!requestId || stopping.has(requestId)) return;
    stopping.add(requestId);
    listsKey = "";
    render();
    const response = await send("exec.cancel", { requestId });
    if (!response.ok) {
      stopping.delete(requestId);
      listsKey = "";
      render();
      toast(response.error || "Could not stop the command.", "error");
      return;
    }
    toast("Stopping command…");
    void poll();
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

  async function retry() {
    const response = await send("retry");
    if (!response.ok) {
      toast(response.error || "Could not reconnect.", "error");
      return;
    }
    toast("Reconnecting…");
    void poll();
  }

  async function toggleEmergency() {
    const engaged = emergencyEngaged();
    ui.emergencyBtn.disabled = true;
    const response = await send("emergency.stop", { engage: !engaged });
    ui.emergencyBtn.disabled = false;
    if (!response.ok) {
      toast(response.error || "Could not reach Arbiter.", "error");
      return;
    }
    if (state) {
      state.emergency = engaged
        ? { engaged: false, since: null, reason: null }
        : { engaged: true, since: Date.now(), reason: "User pressed emergency stop" };
      render();
    }
    toast(engaged ? "Emergency stop reset." : "Emergency stop engaged. All execution is blocked.", engaged ? "success" : "error");
    void poll();
  }

  async function toggleExtension() {
    ui.activationToggle.disabled = true;
    try {
      extensionEnabled = !extensionEnabled;
      await api.storage.local.set({ [EXTENSION_ENABLED_KEY]: extensionEnabled });
      renderActivation();
      toast(
        extensionEnabled
          ? "Arbiter enabled. Open or reload a chat page to activate it."
          : "Arbiter disabled for pages you open or reload.",
        "success",
      );
    } catch (error) {
      extensionEnabled = !extensionEnabled;
      renderActivation();
      toast("Could not save the activation setting: " + String(error && error.message ? error.message : error), "error");
    } finally {
      ui.activationToggle.disabled = false;
    }
  }

  async function loadExtensionSetting() {
    try {
      const stored = await api.storage.local.get([EXTENSION_ENABLED_KEY]);
      extensionEnabled = Boolean(stored && stored[EXTENSION_ENABLED_KEY] === true);
      renderActivation();
      ui.activationToggle.disabled = false;
    } catch (error) {
      ui.activationTitle.textContent = "Activation unavailable";
      ui.activationHint.textContent = "Could not read the extension setting.";
      toast("Could not read the activation setting: " + String(error && error.message ? error.message : error), "error");
    }
  }

  async function teachActiveTab() {
    if (!extensionEnabled) return;
    ui.teachBtn.disabled = true;
    try {
      const tabs = await api.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || !Number.isInteger(tab.id)) {
        toast("No active chat tab was found.", "error");
        return;
      }
      const response = await api.tabs.sendMessage(tab.id, { type: "arbiter.teach" });
      if (!response || !response.ok) {
        toast(response && response.error ? response.error : "Could not send instructions to the active chat.", "error");
        return;
      }
      toast("Arbiter instructions sent to the active chat.", "success");
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      if (/receiving end does not exist|could not establish connection|no receiver/i.test(detail)) {
        toast("Arbiter is not active in this chat tab. Copy any draft, reload the chat, then try again.", "error");
      } else {
        toast("Could not reach the active chat: " + detail, "error");
      }
    } finally {
      ui.teachBtn.disabled = !extensionEnabled;
    }
  }

  function openSettings() {
    if (api.runtime.openOptionsPage) {
      api.runtime.openOptionsPage().catch(() => {});
    }
    window.close();
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  ui.pairForm.addEventListener("submit", (event) => void handlePair(event));
  ui.activationToggle.addEventListener("click", () => void toggleExtension());
  ui.teachBtn.addEventListener("click", () => void teachActiveTab());

  ui.pairReveal.addEventListener("click", () => {
    const show = ui.pairToken.type === "password";
    ui.pairToken.type = show ? "text" : "password";
    ui.pairReveal.textContent = show ? "Hide" : "Show";
    ui.pairReveal.setAttribute("aria-pressed", show ? "true" : "false");
    ui.pairReveal.setAttribute("aria-label", show ? "Hide pairing token" : "Show pairing token");
  });

  ui.pairPort.addEventListener("input", () => {
    portEdited = true;
  });

  ui.pairControl.addEventListener("click", () => void openControl());
  ui.offlineControl.addEventListener("click", () => void openControl());
  ui.retryBtn.addEventListener("click", () => void retry());
  ui.openControl.addEventListener("click", () => void openControl());
  ui.approvalMore.addEventListener("click", () => void openControl());
  ui.openSettings.addEventListener("click", openSettings);

  ui.approvalList.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-act]") : null;
    if (!button) return;
    const card = button.closest("[data-approval-id]");
    if (!card) return;
    const approvalId = card.dataset.approvalId;
    const action = button.dataset.act;
    if (action === "deny") void decide(approvalId, "deny", "once");
    else if (action === "session") void decide(approvalId, "approve", "session");
    else void decide(approvalId, "approve", "once");
  });

  ui.runList.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-stop]") : null;
    if (!button) return;
    void stopRun(button.dataset.stop);
  });

  ui.emergencyBtn.addEventListener("click", () => void toggleEmergency());

  window.addEventListener("pagehide", shutdown, { once: true });
  window.addEventListener("unload", shutdown, { once: true });

  function shutdown() {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearInterval(tickTimer);
    clearTimeout(toastTimer);
    if (port) {
      try {
        port.disconnect();
      } catch {
        /* already closed */
      }
      port = null;
    }
  }

  void loadExtensionSetting();
  void poll();
  pollTimer = setInterval(() => void poll(), POLL_MS);
  tickTimer = setInterval(updateElapsed, 1000);
})();
