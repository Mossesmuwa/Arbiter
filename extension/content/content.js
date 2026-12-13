"use strict";

/*
 * Arbiter content orchestrator.
 *
 * Responsibilities:
 *  - keep a long-lived `arbiter-hud` port to the background event page
 *  - detect tagged ```arbiter blocks in assistant replies (never other fences)
 *  - send commands one-by-one, wait for real service results, render live output
 *  - inject a result card into the conversation and optionally send a tagged
 *    follow-up message so the AI can continue with real output
 */
(async () => {
  if (window.top !== window) return;
  if (globalThis.__arbiterContentLoaded) return;

  const hostname = (location.hostname || "").toLowerCase();
  const isLocalhost =
    hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".localhost");
  if (!hostname || isLocalhost) return;
  if (!/^https?:$/.test(location.protocol)) return;
  if (!globalThis.ArbiterAdapters || !globalThis.ArbiterHUD) return;

  try {
    const stored = await browser.storage.local.get(["arbiter.extensionEnabled"]);
    if (!stored || stored["arbiter.extensionEnabled"] !== true) return;
  } catch (error) {
    console.error("Arbiter: could not read extension activation setting", error);
    return;
  }

  globalThis.__arbiterContentLoaded = true;

  const adapter = ArbiterAdapters.detect(location);
  const ALLOWED_RUNTIMES = new Set(["powershell", "pwsh", "cmd", "bash", "node", "python", "http"]);
  const READ_ONLY_ACTIONS = new Set([
    "fs.read",
    "fs.search",
    "fs.tree",
    "fs.stat",
    "git.status",
    "system.processes",
    "system.ports",
  ]);
  // File changes follow the access mode: a card in Ask, refused in Read-only, direct in Full.
  const FILE_WRITE_ACTIONS = new Set(["fs.write", "fs.patch"]);
  const MAX_FILE_WRITE_CHARS = 200000;
  const MAX_PATCH_EDITS = 50;
  const MAX_COMMANDS = 5;
  // Detection latency knobs. A tagged fence is normally complete in the DOM as
  // soon as it stops changing, so waiting seconds before showing the approval
  // card only makes the bridge feel laggy. Two consecutive stable scans are
  // still required; the streaming grace is only a ceiling for sites that keep a
  // stop control visible after the reply has finished.
  const STABLE_MS = 450;
  const STREAMING_GRACE_MS = 2500;
  const SCAN_DEBOUNCE_MS = 200;
  const PERIODIC_SCAN_MS = 1000;
  const IDLE_TIMEOUT_MS = 45000;
  const MAX_LOCAL_OUTPUT = 400 * 1024;
  const AUTO_SEND_WINDOW_MS = 10 * 60 * 1000;
  const AUTO_SEND_MAX = 8;

  let conversationId = adapter.getConversationId();
  let conversationKey = adapter.id + "::" + conversationId;

  // Agent mode follows the browser tab, not the exact conversation URL. Sites
  // like Venice AI and ChatGPT mint a conversation id only after the first
  // message, so a per-id flag would switch itself off mid-conversation (and the
  // auto-teach message triggers exactly that navigation). This lives in memory
  // only: document storage is writable by the chat page itself, and a page must
  // never be able to turn execution on.
  let tabAgentMode = false;
  // Whether agent mode has ever been established in *this* document. Used to
  // keep an unrelated state broadcast from baselining a reply that just arrived.
  let modeEverSet = false;

  let port = null;
  let portRetryTimer = null;
  let requestSeq = 0;
  const pending = new Map();

  let connection = "disconnected";
  let servicePort = 17373;
  let server = null;
  let authError = null;
  let lastError = null;
  let settings = {
    autoSendResults: true,
    notify: true,
    autoTeach: true,
    agentPromptTemplate: "",
  };
  let agentModes = Object.create(null);
  let agentMode = false;
  // How much the AI may do without a click. "ask" is the default; the HUD can
  // switch the current tab to "read" (read-only commands only) or "full" (run
  // without a card, except critical commands, which policy still blocks).
  let accessMode = "ask";

  // Blocks that already produced a run are remembered across reloads. Without
  // this, reopening a chat re-scans its history and replays every old command.
  const EXECUTED_STORAGE_KEY = "arbiter.executedBlocks";
  const ACCESS_STORAGE_KEY = "arbiter.accessMode." + adapter.id;
  const AGENT_STORAGE_KEY = "arbiter.agentMode." + adapter.id;
  const EXECUTED_LIMIT = 2000;
  const executedBlocks = new Map();
  let executedReady = false;
  let executedSaveTimer = null;
  let teaching = false;
  let emergency = { engaged: false, since: null, reason: null };

  const runs = new Map();
  const sessions = new Map();
  const sessionBySessionId = new Map();
  const approvalToRequest = new Map();
  const waiters = new Map();
  const sessionWaiters = new Map();
  const exitTimers = new Map();
  let actionSeq = 0;
  const contexts = new Map();
  const seenBlocks = new Set();
  const invalidBlocks = new Set();
  const invalidToasts = new Set();
  const candidates = new Map();
  const resultCards = new Map();
  const recentAutoSends = new Map();
  let autoSendCount = 0;
  let autoSendWindowStart = 0;
  let lastHref = location.href;
  let scanTimer = null;
  let periodicTimer = null;
  let baselineTimer = null;

  /* ------------------------------------------------------------------ */
  /* Small utilities                                                     */
  /* ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function hashText(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36) + "-" + text.length.toString(36);
  }

  function executedKey(text) {
    return adapter.id + "::" + conversationKey + "::" + hashText(String(text || ""));
  }

  function loadExecutedBlocks() {
    let stored;
    try {
      stored = browser.storage.local.get([EXECUTED_STORAGE_KEY, ACCESS_STORAGE_KEY, AGENT_STORAGE_KEY]);
    } catch {
      executedReady = true;
      return;
    }
    Promise.resolve(stored)
      .then((value) => {
        const raw = value && value[EXECUTED_STORAGE_KEY];
        if (raw && typeof raw === "object") {
          for (const [key, at] of Object.entries(raw)) {
            if (typeof key === "string" && key) executedBlocks.set(key, Number(at) || 0);
          }
        }
        const mode = value && value[ACCESS_STORAGE_KEY];
        if (mode === "read" || mode === "full" || mode === "ask") {
          accessMode = mode;
          if (hud) hud.setAccessMode(mode);
        }
        if (value && value[AGENT_STORAGE_KEY] === true) {
          // The user already turned agent mode on for this site. Restore it, but
          // baseline first so an old reply can never execute on reload.
          executedReady = true;
          baselineScan();
          setAgentModeState(true);
          writeTabAgentMode(true);
        }
      })
      .catch(() => {
        /* storage can be unavailable in private windows */
      })
      .finally(() => {
        executedReady = true;
        scheduleScan(0);
      });
  }

  function saveExecutedSoon() {
    if (executedSaveTimer) return;
    executedSaveTimer = setTimeout(() => {
      executedSaveTimer = null;
      try {
        void browser.storage.local.set({
          [EXECUTED_STORAGE_KEY]: Object.fromEntries(executedBlocks),
        });
      } catch {
        /* best effort */
      }
    }, 250);
  }

  function rememberExecuted(text) {
    const key = executedKey(text);
    if (!key) return;
    executedBlocks.set(key, Date.now());
    if (executedBlocks.size > EXECUTED_LIMIT) {
      const oldest = [...executedBlocks.entries()].sort((a, b) => a[1] - b[1]);
      for (let i = 0; i < oldest.length - EXECUTED_LIMIT; i += 1) executedBlocks.delete(oldest[i][0]);
    }
    saveExecutedSoon();
  }

  /* A small in-memory event log for support. It survives debugScan overwrites,
   * so "why did nothing happen?" has an answer that does not need a debugger.
   * Bounded and never persisted; page scripts cannot reach the isolated world. */
  const notes = [];
  function note(event, extra) {
    try {
      const entry = { at: Date.now(), event };
      if (extra && typeof extra === "object") {
        for (const [key, value] of Object.entries(extra)) {
          if (value === undefined) continue;
          entry[key] = typeof value === "string" ? value.slice(0, 200) : value;
        }
      }
      notes.push(entry);
      if (notes.length > 80) notes.splice(0, notes.length - 80);
      globalThis.__arbiterNotes = notes;
    } catch {
      /* diagnostics must never break detection */
    }
  }

  function clip(value, max) {
    const text = String(value == null ? "" : value);
    return text.length > max ? text.slice(0, max) + "\n…[truncated " + (text.length - max) + " chars]" : text;
  }

  function src(source) {
    return {
      site: adapter.id,
      conversationId,
      ...(source || {}),
    };
  }

  function isTerminalStatus(status) {
    return ["done", "error", "denied", "cancelled"].includes(status);
  }

  function statusText(result) {
    if (!result) return "unknown";
    if (result.status === "denied") return "denied";
    if (result.status === "cancelled") return "cancelled";
    if (result.timedOut) return "timed out";
    if (result.status === "error") return "error";
    if (result.status === "running") return "running";
    return "ok";
  }

  /* ------------------------------------------------------------------ */
  /* HUD                                                                 */
  /* ------------------------------------------------------------------ */

  let hud = null;
  try {
    hud = ArbiterHUD.createHud({
      version: "0.1.0",
      callbacks: {
        onDecision: (approvalId, decision, scope) => decide(approvalId, decision, scope),
        onCancel: (requestId) => cancelRun(requestId),
        onStopSession: (sessionId) => stopSession(sessionId),
        onEmergency: (engage) => setEmergency(engage),
        onStopAll: () => stopAll(),
        onRetry: () => retryConnection(),
        onOpenControl: () => openControl(),
        onOpenOptions: () => openOptions(),
        onToggleAgent: (enabled) => setAgentMode(enabled),
        onAccessMode: (mode) => setAccessMode(mode),
        onTeach: () => teachAgent(true),
      },
    });
    (document.body || document.documentElement).appendChild(hud.host);
    hud.setConnection({ connection: "connecting", port: servicePort });
    hud.setEmergency(emergency);
    hud.setAgentMode(false);
    hud.setAccessMode(accessMode);
  } catch (error) {
    console.error("Arbiter: could not mount HUD", error);
    hud = null;
  }

  /* ------------------------------------------------------------------ */
  /* Background port                                                     */
  /* ------------------------------------------------------------------ */

  function schedulePortRetry() {
    if (portRetryTimer) return;
    portRetryTimer = setTimeout(() => {
      portRetryTimer = null;
      connectPort();
    }, 1500);
  }

  function connectPort() {
    if (port) return;
    try {
      port = browser.runtime.connect({ name: "arbiter-hud" });
    } catch (error) {
      port = null;
      schedulePortRetry();
      return;
    }
    port.onMessage.addListener(onPortMessage);
    note("port-connected");
    port.onDisconnect.addListener(() => {
      port = null;
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error: "Extension background disconnected." });
      }
      pending.clear();
      for (const [requestId, waiter] of sessionWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ status: "error", requestId, error: "Extension background disconnected." });
      }
      sessionWaiters.clear();
      if (hud) hud.setConnection({ connection: "disconnected", port: servicePort, authError, lastError: "Extension background is restarting." });
      schedulePortRetry();
    });
    port.postMessage({ type: "register", site: adapter.id, url: location.href, conversationKey });
    port.postMessage({ type: "state.get" });
  }

  function request(type, payload, timeoutMs) {
    return new Promise((resolve) => {
      if (!port) {
        resolve({ ok: false, error: "Background connection is not ready yet." });
        return;
      }
      const id = "c" + (++requestSeq).toString(36);
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: "Timed out waiting for the extension background." });
      }, timeoutMs || 15000);
      pending.set(id, { resolve, timer });
      try {
        port.postMessage({ type, ...(payload || {}), id });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: String(error && error.message ? error.message : error) });
      }
    });
  }

  function onPortMessage(message) {
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "ack": {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        entry.resolve({ ok: Boolean(message.ok), data: message.data || null, error: message.error || null });
        break;
      }
      case "state":
        applyState(message);
        break;
      case "approval.request":
        if (hud && message.approval) hud.upsertApproval(message.approval);
        if (message.approval && message.approval.requestId) {
          approvalToRequest.set(message.approval.approvalId, message.approval.requestId);
        }
        break;
      case "approval.resolved":
        onApprovalResolved(message);
        break;
      case "run.updated":
        onRunUpdated(message.run);
        break;
      case "exec.started":
        onExecStarted(message);
        break;
      case "exec.output":
        onExecOutput(message);
        break;
      case "exec.exit":
        onExecExit(message);
        break;
      case "exec.result":
        onExecResult(message.result);
        break;
      case "exec.denied":
        onExecDenied(message);
        break;
      case "session.started":
        onSessionStarted(message);
        break;
      case "session.output":
        onSessionOutput(message);
        break;
      case "session.exit":
        onSessionExit(message);
        break;
      case "session.denied":
        onSessionDenied(message);
        break;
      case "session.error":
        onSessionError(message);
        break;
      default:
        break;
    }
  }

  function applyState(state) {
    if (!state || typeof state !== "object") return;
    connection = state.connection || "disconnected";
    servicePort = Number(state.port) || servicePort;
    server = state.server || null;
    authError = state.authError || null;
    lastError = state.lastError || null;
    emergency = state.emergency || { engaged: false };
    settings = { ...settings, ...(state.settings || {}) };
    agentModes = state.agentModes && typeof state.agentModes === "object" ? state.agentModes : Object.create(null);

    if (hud) {
      hud.setConnection({
        connection,
        port: servicePort,
        server,
        authError,
        lastError,
      });
      hud.setEmergency(emergency);
      if (Array.isArray(state.approvals)) hud.setApprovals(state.approvals);
      if (Array.isArray(state.terminals)) hud.setSessions(state.terminals);
      if (Array.isArray(state.runs)) {
        for (const run of state.runs) {
          if (run && run.requestId && run.approvalId) approvalToRequest.set(run.approvalId, run.requestId);
        }
        hud.setRuns(state.runs);
      }
    }

    // Agent mode must reconcile even if the HUD failed to mount; otherwise a
    // broken panel could silently freeze execution state for the whole tab.
    const desired = Boolean(
      (agentModes[conversationKey] && agentModes[conversationKey].enabled) || readTabAgentMode(),
    );
    if (desired !== agentMode) {
      // Only baseline when this document has not yet established agent mode.
      // A state broadcast can flip `desired` long after the page loaded, and a
      // baseline then would silently mark a reply that just appeared as history.
      // User-initiated enables still baseline from setAgentMode().
      if (desired && !modeEverSet) baselineScan();
      setAgentModeState(desired);
      if (desired) writeTabAgentMode(true);
      if (!desired) haltAll("agent-off");
    }

    if (emergency.engaged) haltAll("emergency-stop");
  }

  function readTabAgentMode() {
    return tabAgentMode;
  }

  function writeTabAgentMode(enabled) {
    tabAgentMode = Boolean(enabled);
  }

  function setAgentModeState(enabled) {
    agentMode = Boolean(enabled);
    if (agentMode) modeEverSet = true;
    if (hud) hud.setAgentMode(agentMode);
  }

  function saveAgentModePreference(enabled) {
    try {
      void browser.storage.local.set({ [AGENT_STORAGE_KEY]: Boolean(enabled) });
    } catch {
      /* storage can be unavailable in private windows */
    }
  }

  function setAccessMode(mode) {
    const next = mode === "read" || mode === "full" ? mode : "ask";
    if (next === accessMode) return;
    accessMode = next;
    try {
      void browser.storage.local.set({ [ACCESS_STORAGE_KEY]: next });
    } catch {
      /* storage can be unavailable in private windows */
    }
    if (hud) {
      hud.setAccessMode(next);
      if (next === "full") {
        hud.toast("Full access: commands, terminals and file changes run without a card. Critical commands stay blocked.", "warn");
      } else if (next === "read") {
        hud.toast("Read-only: anything that can change your PC is denied without a card.", "info");
      }
    }
  }

  function cycleAccessMode() {
    const order = ["ask", "read", "full"];
    const next = order[(order.indexOf(accessMode) + 1) % order.length];
    setAccessMode(next);
    if (next === "ask" && hud) hud.toast("Access: ask before every command.", "info");
  }

  // One keystroke to cycle access: Alt+Shift+A (ignored while typing).
  window.addEventListener("keydown", (event) => {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    if (String(event.key).toLowerCase() !== "a") return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName || ""))) return;
    event.preventDefault();
    cycleAccessMode();
  }, true);

  function onRunUpdated(run) {
    if (!run || !run.requestId) return;
    const record = runs.get(run.requestId);
    if (record) record.status = run.status || record.status;
    if (hud) hud.upsertRun(run);
  }

  function onExecStarted(message) {
    const record = runs.get(message.requestId);
    if (record) {
      record.status = "running";
      record.pid = message.pid || record.pid;
      record.startedAt = message.startedAt || record.startedAt;
    }
    if (hud) {
      const run = record ? { ...record.meta, status: "running", pid: message.pid } : { requestId: message.requestId, command: "", status: "running", pid: message.pid };
      hud.upsertRun(run);
    }
  }

  function appendLocalOutput(record, stream, data) {
    if (!record || typeof data !== "string" || !data) return;
    const key = stream === "stderr" ? "stderr" : "stdout";
    const room = MAX_LOCAL_OUTPUT - record[key].length;
    if (room > 0) record[key] += data.slice(0, room);
    if (data.length > room) record.truncated = true;
  }

  function onExecOutput(message) {
    const record = runs.get(message.requestId);
    if (record) {
      appendLocalOutput(record, message.stream, message.data);
      if (message.stream === "stdout" && record.meta) record.meta.truncated = record.truncated;
    }
    if (hud) hud.appendOutput(message.requestId, message.stream, message.data);
  }

  function onExecExit(message) {
    const record = runs.get(message.requestId);
    if (record) {
      record.status = message.cancelled ? "cancelled" : message.code === 0 ? "done" : "error";
      record.code = message.code;
      record.cancelled = Boolean(message.cancelled);
      record.timedOut = Boolean(message.timedOut);
      record.truncated = Boolean(message.truncated) || record.truncated;
      record.durationMs = message.durationMs;
    }
    // exec.result normally follows; give it a moment before synthesising one.
    if (exitTimers.has(message.requestId)) clearTimeout(exitTimers.get(message.requestId));
    exitTimers.set(
      message.requestId,
      setTimeout(() => {
        exitTimers.delete(message.requestId);
        if (!record || record.terminal) return;
        const result = synthesiseResult(record, message);
        finaliseRun(result);
      }, 650),
    );
  }

  function synthesiseResult(record, message) {
    const meta = record.meta || {};
    return {
      requestId: record.requestId,
      command: meta.command || record.command || "",
      runtime: meta.runtime || record.runtime || "",
      cwd: meta.cwd || record.cwd || "",
      status: message.cancelled ? "cancelled" : message.code === 0 ? "done" : "error",
      code: message.code,
      durationMs: message.durationMs,
      cancelled: Boolean(message.cancelled),
      timedOut: Boolean(message.timedOut),
      truncated: Boolean(message.truncated) || Boolean(record.truncated),
      stdout: record.stdout || "",
      stderr: record.stderr || "",
      stdoutTail: "",
      error: null,
      endedAt: Date.now(),
    };
  }

  function onExecResult(result) {
    if (!result || !result.requestId) return;
    const record = runs.get(result.requestId);
    if (record) {
      if (typeof result.stdout === "string" && result.stdout.length > record.stdout.length) record.stdout = result.stdout;
      if (typeof result.stderr === "string" && result.stderr.length > record.stderr.length) record.stderr = result.stderr;
    }
    finaliseRun(result);
  }

  function onExecDenied(message) {
    const record = runs.get(message.requestId);
    const meta = (record && record.meta) || (message.run || {});
    const result = {
      ...(message.run || {}),
      requestId: message.requestId,
      command: meta.command || "",
      runtime: meta.runtime || "",
      cwd: meta.cwd || "",
      status: "denied",
      code: null,
      durationMs: null,
      stdout: (record && record.stdout) || "",
      stderr: (record && record.stderr) || "",
      error: message.message || message.reason || "Denied",
      endedAt: Date.now(),
    };
    finaliseRun(result);
  }

  /* ------------------------------------------------------------------ */
  /* Persistent terminals                                               */
  /* ------------------------------------------------------------------ */

  function sessionResult(record, overrides) {
    const meta = record.meta || {};
    return {
      requestId: record.requestId,
      sessionId: record.sessionId || "",
      title: meta.title || "",
      command: meta.command || "",
      runtime: meta.runtime || "",
      cwd: meta.cwd || "",
      status: record.status || "running",
      code: null,
      durationMs: null,
      cancelled: false,
      timedOut: false,
      truncated: Boolean(record.truncated),
      stdout: record.stdout || "",
      stderr: record.stderr || "",
      error: null,
      endedAt: null,
      ...(overrides || {}),
    };
  }

  function waitForSessionStart(requestId, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        sessionWaiters.delete(requestId);
        resolve({ status: "error", requestId, error: "Timed out waiting for the terminal to start." });
      }, timeoutMs || 600000);
      sessionWaiters.set(requestId, { resolve, timer });
    });
  }

  function resolveSessionWaiter(requestId, result) {
    const waiter = sessionWaiters.get(requestId);
    if (!waiter) return;
    sessionWaiters.delete(requestId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  function onSessionStarted(message) {
    const record = sessions.get(message.requestId);
    if (!record || record.terminal || record.started) return;
    record.started = true;
    record.sessionId = message.sessionId || record.sessionId;
    if (record.sessionId) sessionBySessionId.set(record.sessionId, record.requestId);
    record.status = "running";
    Object.assign(record.meta, {
      title: message.title || record.meta.title,
      runtime: message.runtime || record.meta.runtime,
      command: message.command || record.meta.command,
      cwd: message.cwd || record.meta.cwd,
      pid: message.pid || record.meta.pid || null,
      startedAt: message.startedAt || Date.now(),
      risk: message.risk || record.meta.risk || null,
    });
    if (hud) hud.upsertSession(message);
    const started = sessionResult(record, { status: "running" });
    insertResultCard(record.ctx, started);
    if (record.ctx) record.ctx.results.push(started);
    resolveSessionWaiter(record.requestId, {
      status: "running",
      requestId: record.requestId,
      sessionId: record.sessionId,
    });
  }

  function onSessionOutput(message) {
    const requestId = sessionBySessionId.get(message.sessionId);
    const record = requestId ? sessions.get(requestId) : null;
    if (record) appendLocalOutput(record, message.stream, message.data);
    if (hud) hud.appendSessionOutput(message.sessionId, message.stream, message.data);
  }

  function onSessionExit(message) {
    const requestId = message.requestId || sessionBySessionId.get(message.sessionId);
    const record = requestId ? sessions.get(requestId) : null;
    if (!record) {
      if (hud) hud.finishSession(message);
      return;
    }
    finaliseSession(record, {
      status: message.cancelled ? "cancelled" : message.code === 0 ? "done" : "error",
      code: message.code,
      durationMs: message.durationMs,
      cancelled: Boolean(message.cancelled),
      truncated: Boolean(message.truncated) || record.truncated,
      error: message.error || null,
      endedAt: Date.now(),
    });
  }

  function onSessionDenied(message) {
    const record = sessions.get(message.requestId);
    if (!record) return;
    finaliseSession(record, {
      status: "denied",
      error: message.message || message.reason || "Denied",
      endedAt: Date.now(),
    });
    if (hud) hud.toast("Terminal request denied.", "info");
  }

  function onSessionError(message) {
    const requestId = message.requestId || (message.sessionId ? sessionBySessionId.get(message.sessionId) : null);
    const record = requestId ? sessions.get(requestId) : null;
    if (!record) return;
    finaliseSession(record, {
      status: "error",
      error: message.message || "The terminal failed.",
      endedAt: Date.now(),
    });
  }

  function finaliseSession(record, overrides) {
    if (!record || record.terminal) return;
    record.terminal = true;
    record.status = overrides.status;
    Object.assign(record.meta, overrides);
    const result = sessionResult(record, overrides);
    if (hud && record.sessionId) {
      hud.finishSession({
        sessionId: record.sessionId,
        status: result.status,
        code: result.code,
        durationMs: result.durationMs,
        cancelled: result.cancelled,
        truncated: result.truncated,
        error: result.error,
      });
    }
    resolveSessionWaiter(record.requestId, result);
    const card = resultCards.get(record.requestId);
    if (card) card.update(result);
    else if (record.ctx) insertResultCard(record.ctx, result);
    if (record.ctx) {
      const index = record.ctx.results.findIndex((entry) => entry && entry.requestId === record.requestId);
      if (index >= 0) record.ctx.results[index] = result;
      else if (!record.ctx.completed) record.ctx.results.push(result);
    }
    if (record.status === "denied" && record.ctx) {
      record.ctx.halted = true;
      record.ctx.haltReason = "denied";
    }
    pruneSessionRecords();
  }

  function pruneSessionRecords() {
    if (sessions.size <= 60) return;
    for (const [requestId, record] of sessions) {
      if (sessions.size <= 40) break;
      if (!record.terminal) continue;
      sessions.delete(requestId);
      if (record.sessionId) sessionBySessionId.delete(record.sessionId);
    }
  }

  function onApprovalResolved(message) {
    if (!message) return;
    if (hud) hud.resolveApproval(message.approvalId, message.decision);
    if (message.decision !== "deny") return;
    const requestId = message.requestId || approvalToRequest.get(message.approvalId);
    if (!requestId) return;
    const sessionRecord = sessions.get(requestId);
    if (sessionRecord && !sessionRecord.terminal) {
      finaliseSession(sessionRecord, {
        status: "denied",
        error: "Denied by user",
        durationMs: 0,
        endedAt: Date.now(),
      });
      return;
    }
    const record = runs.get(requestId);
    if (record && record.terminal) return;
    const meta = (record && record.meta) || {};
    finaliseRun({
      ...meta,
      requestId,
      command: meta.command || (record && record.command) || "",
      runtime: meta.runtime || "",
      cwd: meta.cwd || "",
      status: "denied",
      code: null,
      stdout: (record && record.stdout) || "",
      stderr: "",
      error: "Denied by user",
      durationMs: 0,
      endedAt: Date.now(),
    });
  }

  function finaliseRun(result) {
    if (!result || !result.requestId) return;
    const record = runs.get(result.requestId);
    if (record) {
      if (record.terminal) return;
      record.terminal = true;
      record.status = result.status;
      Object.assign(record.meta || {}, result);
    }
    if (exitTimers.has(result.requestId)) {
      clearTimeout(exitTimers.get(result.requestId));
      exitTimers.delete(result.requestId);
    }
    if (hud) hud.finishRun(result);
    const waiter = waiters.get(result.requestId);
    if (waiter) {
      waiters.delete(result.requestId);
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    }
    if (record && record.ctx) {
      record.ctx.results.push(result);
      insertResultCard(record.ctx, result);
    }
  }

  function waitForTerminal(requestId, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(requestId);
        const record = runs.get(requestId);
        resolve({
          requestId,
          command: (record && record.meta && record.meta.command) || "",
          runtime: (record && record.meta && record.meta.runtime) || "",
          status: "error",
          code: null,
          stdout: (record && record.stdout) || "",
          stderr: (record && record.stderr) || "",
          error: "Timed out waiting for the service result.",
          durationMs: null,
          endedAt: Date.now(),
        });
      }, timeoutMs || 1900000);
      waiters.set(requestId, { resolve, timer });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Block detection                                                     */
  /* ------------------------------------------------------------------ */

  function stripFence(text) {
    let value = String(text || "").replace(/\r\n/g, "\n").trim();
    const fenced = value.match(/^```arbiter(?:-tool)?[^\n]*\n([\s\S]*?)\n?```\s*$/i);
    if (fenced) return fenced[1].trim();
    if (/^```arbiter(?:-tool)?/i.test(value)) {
      value = value.replace(/^```[^\n]*\n?/, "").replace(/\n?```\s*$/, "");
    }
    return value.trim();
  }

  function cleanCodeText(text) {
    let value = stripFence(text);
    // Some renderers put the language label inside the block.
    value = value.replace(/^arbiter(?:-tool)?\s*\n/i, "").trim();
    return value;
  }

  function blockHeaderLabel(blockEl) {
    // Renderers disagree about where the language label lives. Some (e.g.
    // Venice AI) keep it in a `code-block-header` div that is a sibling of the
    // <pre> wrapper, two levels above the <pre> itself. Walk up a few wrappers,
    // stopping as soon as an ancestor also holds another block, so a shared
    // message container can never lend a sibling's label to this block.
    let node = blockEl;
    for (let depth = 0; depth < 4 && node && node.parentElement; depth += 1) {
      node = node.parentElement;
      if (node.querySelectorAll("pre").length > 1) break;
      // Check the exact leaf label first. Renderers commonly put the language
      // in its own span next to a copy button; a header's collapsed text can
      // concatenate into "arbiterCopy code", where a word-boundary test fails
      // because "r" and "C" are both word characters.
      for (const leaf of node.querySelectorAll("span, div, code")) {
        if (leaf.children.length || leaf.contains(blockEl) || blockEl.contains(leaf)) continue;
        const text = (leaf.textContent || "").trim();
        if (/^arbiter(?:-tool)?$/i.test(text)) return text;
      }
      const headers = node.querySelectorAll(
        "[class*='language' i], [class*='header' i], [class*='title' i], [data-language]"
      );
      for (const header of headers) {
        if (header.contains(blockEl)) continue;
        const label = (header.textContent || "").replace(/\s+/g, " ").trim();
        if (label && label.length <= 80) return label;
      }
    }
    return "";
  }

  function hasArbiterTag(value) {
    const text = String(value || "").trim();
    if (!text) return false;
    // Exact language label, a delimited word, or a label the renderer glued to
    // UI text ("arbiterCopy code"). Lowercase follow-on characters are rejected
    // so ordinary words like "arbiters" never qualify.
    return (
      /^arbiter(?:-tool)?$/i.test(text) ||
      /(?:^|[^A-Za-z0-9])arbiter(?:-tool)?(?![A-Za-z0-9])/i.test(text) ||
      /^arbiter(?:-tool)?(?=[A-Z])/.test(text)
    );
  }

  function looksTagged(blockEl, codeEl, rawText) {
    const classText = [
      blockEl.getAttribute("class") || "",
      codeEl.getAttribute("class") || "",
      blockEl.getAttribute("data-language") || "",
      codeEl.getAttribute("data-language") || "",
      blockEl.getAttribute("data-code-language") || "",
      codeEl.getAttribute("data-code-language") || "",
      blockEl.parentElement ? blockEl.parentElement.getAttribute("data-language") || "" : "",
    ].join(" ");
    if (hasArbiterTag(classText)) return true;

    if (hasArbiterTag(blockHeaderLabel(blockEl))) return true;
    return /^```arbiter(?:-tool)?\b/i.test(String(rawText || "").trim());
  }

  function collectTaggedBlocks() {
    // Always scan the whole document. Adapter containers are a hint for message
    // resolution, not a hard boundary: chat UIs re-parent messages, keep empty
    // duplicate scrollers, and create conversation ids late. A block can only be
    // queued if it carries an `arbiter` label, so scanning broadly is safe.
    const container = adapter.getMessagesContainer() || document.body;
    const nodes = document.body.querySelectorAll("pre, code");
    const blocks = [];
    const handled = new Set();
    // Only skip the actual composer. Some chat UIs wrap the whole thread in a
    // <form>, so a broad form/contenteditable guard would discard every reply.
    // Cache it once per scan instead of re-querying for every node.
    const composer = adapter.getComposer();

    for (const node of nodes) {
      if (node.closest("[data-arbiter-ui]")) continue;
      if (composer && composer.contains(node)) continue;
      const blockEl = node.tagName === "PRE" ? node : node.closest("pre") || node;
      if (handled.has(blockEl)) continue;
      handled.add(blockEl);
      if (blockEl.querySelector("pre")) continue;
      // Hidden copies (mobile/desktop duplicates, collapsed panels) must not
      // burn a "seen" key for the visible reply the user is actually reading.
      if (typeof adapter.isVisible === "function" && !adapter.isVisible(blockEl)) continue;
      const codeEl = blockEl.tagName === "PRE" ? blockEl.querySelector("code") : blockEl;
      if (!codeEl) continue;
      const rawText = codeEl.textContent || blockEl.textContent || "";
      if (!looksTagged(blockEl, codeEl, rawText)) continue;
      const text = cleanCodeText(rawText);
      if (!text) continue;
      blocks.push({ blockEl, codeEl, text });
    }
    return { container, blocks };
  }

  function parseCommands(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { error: "the block is not valid JSON" };
    }
    let items = [];
    if (Array.isArray(parsed)) items = parsed;
    else if (parsed && typeof parsed === "object" && Array.isArray(parsed.commands)) items = parsed.commands;
    else if (parsed && typeof parsed === "object") items = [parsed];
    else return { error: "expected a JSON object with a command or action" };

    const commands = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (item.tool === "http.fetch" || item.action === "http.fetch") {
        const fetched = parseHttpFetchItem(item);
        if (fetched.error) return { error: fetched.error };
        commands.push(fetched.entry);
        continue;
      }
      if (item.tool === "shell.background") {
        const parsedAction = parseActionItem({ ...item, action: "session.start" });
        if (parsedAction.error) return { error: parsedAction.error };
        commands.push(parsedAction.entry);
        continue;
      }
      if (item.action != null) {
        const parsedAction = parseActionItem(item);
        if (parsedAction.error) return { error: parsedAction.error };
        commands.push(parsedAction.entry);
        continue;
      }
      const command = typeof item.command === "string" ? item.command.trim() : "";
      if (!command) continue;
      if (command.length > 8000) return { error: "the command is longer than 8000 characters" };
      const runtimeRaw = item.runtime == null || item.runtime === "" ? "" : String(item.runtime).toLowerCase();
      if (runtimeRaw && !ALLOWED_RUNTIMES.has(runtimeRaw)) {
        return { error: `unsupported runtime "${item.runtime}"` };
      }
      let timeoutMs = null;
      if (Number.isFinite(Number(item.timeoutMs))) {
        timeoutMs = Math.min(1800000, Math.max(1000, Math.round(Number(item.timeoutMs))));
      }
      commands.push({
        kind: "exec",
        command,
        runtime: runtimeRaw,
        cwd: typeof item.cwd === "string" ? item.cwd.slice(0, 512) : "",
        reason: typeof item.reason === "string" ? item.reason.slice(0, 400) : "",
        timeoutMs,
      });
    }
    if (!commands.length) return { error: "no valid command or action found" };
    return { commands };
  }

  function parseHttpFetchItem(item) {
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!url) return { error: "http.fetch requires a url" };
    if (url.length > 2048) return { error: "http.fetch url is too long" };
    let target;
    try {
      target = new URL(url);
    } catch {
      return { error: "http.fetch url is not a valid URL" };
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return { error: "http.fetch only supports http and https" };
    }
    if (target.username || target.password) {
      return { error: "http.fetch does not allow credentials in the URL" };
    }
    const method = item.method == null || item.method === "" ? "GET" : String(item.method).toUpperCase();
    if (method !== "GET" && method !== "POST") {
      return { error: "http.fetch supports GET and POST only" };
    }
    const headers = {};
    if (item.headers != null) {
      if (typeof item.headers !== "object" || Array.isArray(item.headers)) {
        return { error: "http.fetch headers must be an object of strings" };
      }
      for (const [name, value] of Object.entries(item.headers)) {
        if (typeof value !== "string") return { error: "http.fetch header values must be strings" };
        if (/^(?:host|content-length|connection|transfer-encoding)$/i.test(name)) {
          return { error: `http.fetch header "${name}" is not allowed` };
        }
        headers[name.slice(0, 120)] = value.slice(0, 2000);
      }
    }
    let body = null;
    if (item.body != null) {
      if (item.body !== "" && typeof item.body !== "string") {
        return { error: "http.fetch body must be a string" };
      }
      if (String(item.body).length > 65536) return { error: "http.fetch body is too large" };
      if (method !== "POST") return { error: "http.fetch body is only allowed with POST" };
      body = String(item.body);
    }
    return {
      entry: {
        kind: "exec",
        tool: "http.fetch",
        command: `${method} ${url}`,
        runtime: "http",
        fetch: { url, method, headers, body },
        cwd: "",
        reason: typeof item.reason === "string" ? item.reason.slice(0, 400) : "",
        timeoutMs: null,
      },
    };
  }

  function parseActionItem(item) {
    const action = typeof item.action === "string" ? item.action.trim() : "";
    if (!action) return { error: "the action must be a non-empty string" };

    if (action === "session.start") {
      const command = typeof item.command === "string" ? item.command.trim() : "";
      if (!command) return { error: "session.start requires a command" };
      if (command.length > 8000) return { error: "the command is longer than 8000 characters" };
      const runtime = item.runtime == null || item.runtime === "" ? "" : String(item.runtime).toLowerCase();
      if (runtime && !ALLOWED_RUNTIMES.has(runtime)) return { error: `unsupported runtime "${item.runtime}"` };
      return {
        entry: {
          kind: "session_start",
          action,
          command,
          runtime,
          cwd: typeof item.cwd === "string" ? item.cwd.slice(0, 512) : "",
          title: typeof item.title === "string" ? item.title.slice(0, 120) : "",
          reason: typeof item.reason === "string" ? item.reason.slice(0, 400) : "",
          label: "start " + (runtime || "shell") + (item.title ? " · " + String(item.title).slice(0, 80) : ""),
        },
      };
    }

    if (action === "session.write" || action === "session.read" || action === "session.stop") {
      const sessionId = typeof item.sessionId === "string" ? item.sessionId.trim().slice(0, 160) : "";
      if (!sessionId) return { error: `${action} requires a sessionId` };
      const payload = { sessionId };
      if (action === "session.write") {
        const data = typeof item.data === "string" ? item.data : "";
        if (!data) return { error: "session.write requires data" };
        if (data.length > 65536) return { error: "session.write data is longer than 65536 characters" };
        payload.data = data;
        payload.newline = item.newline !== false;
      } else if (action === "session.read") {
        if (Number.isFinite(Number(item.limit))) {
          payload.limit = Math.min(512 * 1024, Math.max(1024, Math.round(Number(item.limit))));
        }
      } else {
        payload.reason = typeof item.reason === "string" ? item.reason.slice(0, 300) : "";
      }
      return {
        entry: { kind: "action", action, payload, command: sessionId, label: `${action} ${sessionId}` },
      };
    }

    if (READ_ONLY_ACTIONS.has(action)) {
      const payload = {};
      const path = typeof item.path === "string" ? item.path.trim() : "";
      if (["fs.read", "fs.search", "fs.tree", "fs.stat", "git.status"].includes(action) && !path) {
        return { error: `${action} requires a path` };
      }
      if (path) payload.path = path.slice(0, 1024);
      if (action === "fs.search") {
        if (typeof item.query !== "string" || !item.query.trim()) return { error: "fs.search requires a query" };
        payload.query = item.query.trim().slice(0, 500);
        payload.regex = Boolean(item.regex);
        if (typeof item.include === "string" && item.include.trim()) payload.include = item.include.trim().slice(0, 200);
        if (Number.isFinite(Number(item.maxResults))) {
          payload.maxResults = Math.min(1000, Math.max(1, Math.round(Number(item.maxResults))));
        }
        if (Number.isFinite(Number(item.contextLines))) {
          payload.contextLines = Math.min(5, Math.max(0, Math.round(Number(item.contextLines))));
        }
      } else if (action === "fs.read") {
        if (Number.isFinite(Number(item.startLine))) payload.startLine = Math.max(1, Math.round(Number(item.startLine)));
        if (Number.isFinite(Number(item.endLine))) payload.endLine = Math.max(1, Math.round(Number(item.endLine)));
        if (payload.startLine && payload.endLine && payload.endLine < payload.startLine) {
          return { error: "fs.read endLine must not be before startLine" };
        }
        if (Number.isFinite(Number(item.maxBytes))) {
          payload.maxBytes = Math.min(1048576, Math.max(1024, Math.round(Number(item.maxBytes))));
        }
      } else if (action === "fs.tree") {
        if (Number.isFinite(Number(item.depth))) payload.depth = Math.min(8, Math.max(0, Math.round(Number(item.depth))));
      } else if (action === "system.processes") {
        if (typeof item.filter === "string") payload.filter = item.filter.slice(0, 120);
        if (Number.isFinite(Number(item.limit))) payload.limit = Math.min(300, Math.max(1, Math.round(Number(item.limit))));
      }
      return {
        entry: {
          kind: "action",
          action,
          payload,
          command: path || action,
          label: action + (path ? " " + path : "") + (action === "fs.search" ? " · " + payload.query : ""),
        },
      };
    }

    if (FILE_WRITE_ACTIONS.has(action)) {
      const path = typeof item.path === "string" ? item.path.trim() : "";
      if (!path) return { error: `${action} requires a path` };
      const payload = { path: path.slice(0, 1024) };
      let detail = "";
      if (action === "fs.write") {
        if (typeof item.content !== "string") return { error: "fs.write requires content (a string)" };
        if (item.content.length > MAX_FILE_WRITE_CHARS) {
          return { error: `fs.write content is longer than ${MAX_FILE_WRITE_CHARS} characters; write it in parts` };
        }
        payload.content = item.content;
        payload.createDirs = Boolean(item.createDirs);
        detail = ` · ${item.content.length} chars`;
      } else {
        if (!Array.isArray(item.edits) || !item.edits.length) {
          return { error: "fs.patch requires a non-empty edits array of {find, replace}" };
        }
        if (item.edits.length > MAX_PATCH_EDITS) return { error: `fs.patch allows at most ${MAX_PATCH_EDITS} edits` };
        const edits = [];
        for (const [index, edit] of item.edits.entries()) {
          if (!edit || typeof edit.find !== "string" || !edit.find) {
            return { error: `fs.patch edit ${index + 1} needs a non-empty "find" string` };
          }
          if (edit.replace != null && typeof edit.replace !== "string") {
            return { error: `fs.patch edit ${index + 1} "replace" must be a string` };
          }
          edits.push({ find: edit.find, replace: edit.replace || "", all: Boolean(edit.all) });
        }
        payload.edits = edits;
        detail = ` · ${edits.length} edit(s)`;
      }
      return {
        entry: {
          kind: "action",
          action,
          payload,
          command: path,
          reason: typeof item.reason === "string" ? item.reason.slice(0, 400) : "",
          label: action + " " + path + detail,
        },
      };
    }

    return { error: `unsupported action "${action}"` };
  }

  function scheduleScan(delay) {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, delay == null ? SCAN_DEBOUNCE_MS : delay);
  }

  // Diagnostics for support and automated checks. This lives in the content
  // script's isolated world, so page scripts can neither read nor spoof it.
  function debugScan(extra) {
    try {
      globalThis.__arbiterDebug = {
        at: Date.now(),
        href: location.href,
        ...extra,
      };
    } catch {
      /* diagnostics must never break detection */
    }
  }

  const executedSkips = new Set();
  function noteExecutedSkip(key) {
    if (executedSkips.has(key)) return;
    executedSkips.add(key);
    if (executedSkips.size > 200) executedSkips.delete(executedSkips.values().next().value);
    note("skip-executed", { key });
  }

  function scan(options) {
    const baseline = Boolean(options && options.baseline);
    if (!executedReady) return;
    if (!agentMode && !baseline) return;
    let container;
    let blocks;
    try {
      ({ container, blocks } = collectTaggedBlocks());
    } catch (error) {
      debugScan({ error: String((error && error.message) || error) });
      return;
    }
    const now = Date.now();
    const activeKeys = new Set();

    for (const block of blocks) {
      const messageEl = adapter.resolveMessageElement(block.blockEl, container);
      if (!messageEl) continue;
      const messageKey = adapter.messageKey(messageEl);
      const key = messageKey + "::" + hashText(block.text);
      activeKeys.add(key);
      if (executedBlocks.has(executedKey(block.text))) {
        seenBlocks.add(key);
        noteExecutedSkip(executedKey(block.text));
        continue;
      }
      if (seenBlocks.has(key) || invalidBlocks.has(key)) continue;
      if (baseline) {
        seenBlocks.add(key);
        continue;
      }
      const existing = candidates.get(key);
      if (existing) {
        if (existing.text !== block.text) {
          existing.text = block.text;
          existing.since = now;
        }
        existing.blockEl = block.blockEl;
        existing.messageEl = messageEl;
      } else {
        candidates.set(key, {
          key,
          text: block.text,
          since: now,
          blockEl: block.blockEl,
          messageEl,
          container,
        });
      }
    }

    for (const key of [...candidates.keys()]) {
      if (!activeKeys.has(key)) candidates.delete(key);
    }
    debugScan({
      agentMode,
      conversationKey,
      container: container && container.tagName ? container.tagName + "." + String(container.className || "").slice(0, 40) : String(container),
      blocks: blocks.length,
      candidates: candidates.size,
      seen: seenBlocks.size,
    });
    if (baseline) return;
    maybeProcessCandidates();
  }

  function baselineScan() {
    scan({ baseline: true });
  }

  function maybeProcessCandidates() {
    const now = Date.now();
    const streaming = safeIsStreaming();
    // A candidate that is too fresh is not lost: schedule one follow-up scan.
    // Without this, a reply that finishes rendering before STABLE_MS would sit
    // in `candidates` forever because no further DOM mutation triggers a scan.
    let retryIn = null;
    const retryAfter = (ms) => {
      retryIn = retryIn == null ? ms : Math.min(retryIn, ms);
    };
    for (const [key, candidate] of [...candidates]) {
      if (!candidate.blockEl.isConnected) {
        candidates.delete(key);
        continue;
      }
      const age = now - candidate.since;
      if (age < STABLE_MS) {
        retryAfter(STABLE_MS - age + 40);
        continue;
      }
      if (streaming && age < STREAMING_GRACE_MS) {
        retryAfter(STREAMING_GRACE_MS - age + 40);
        continue;
      }
      let parsed;
      try {
        parsed = parseCommands(candidate.text);
      } catch {
        parsed = { error: "could not parse the block" };
      }
      if (parsed.error) {
        // Mid-stream the fence can be temporarily unparseable. Keep the
        // candidate and retry once the stream settles instead of blacklisting a
        // block that will become valid a moment later.
        debugScan({ parseError: parsed.error, text: String(candidate.text || "").slice(0, 120) });
        if (streaming) {
          retryAfter(600);
          continue;
        }
        invalidBlocks.add(key);
        candidates.delete(key);
        note("parse-error", { error: parsed.error, text: String(candidate.text || "").slice(0, 300) });
        // Keep a durable diagnostic: the toast disappears after 3.6 s, while the
        // block stays blacklisted until the conversation or mode changes.
        debugScan({ invalid: String(parsed.error || ""), invalidKey: key, text: String(candidate.text || "").slice(0, 120) });
        if (hud && !invalidToasts.has(key)) {
          invalidToasts.add(key);
          if (invalidToasts.size > 200) invalidToasts.delete(invalidToasts.values().next().value);
          hud.toast("Ignored arbiter block: " + String(parsed.error || "").slice(0, 80), "warn");
        }
        continue;
      }
      seenBlocks.add(key);
      candidates.delete(key);
      enqueueCommands(candidate, parsed.commands);
    }
    if (retryIn != null) scheduleScan(Math.min(3000, Math.max(60, retryIn)));
  }

  function safeIsStreaming() {
    try {
      return adapter.isStreaming(adapter.getComposer());
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Command queue (sequential, max 5 per assistant message)             */
  /* ------------------------------------------------------------------ */

  // One content hash can appear twice in the DOM (for example a reply and a
  // collapsed copy of it). The in-flight set stops the same block from being
  // queued twice before the first send is accepted.
  const inflightBlocks = new Set();

  function enqueueCommands(candidate, commands) {
    const blockKey = executedKey(candidate.text);
    if (executedBlocks.has(blockKey) || inflightBlocks.has(blockKey)) {
      note("skip-queued", { key: blockKey });
      return;
    }
    note("enqueue", { messageKey: adapter.messageKey(candidate.messageEl), count: commands.length });
    const messageKey = adapter.messageKey(candidate.messageEl);
    let ctx = contexts.get(messageKey);
    if (ctx && (ctx.halted || ctx.completed)) {
      // An assistant turn can contain more than one tagged block, and a send
      // failure should not permanently silence the message. Re-open the context
      // rather than dropping work the user was shown. A running context keeps
      // its queue, so the next block is appended and picked up in order.
      if (ctx.running) return;
      ctx.halted = false;
      ctx.completed = false;
      ctx.haltReason = null;
    }
    if (!ctx) {
      ctx = {
        key: messageKey,
        messageEl: candidate.messageEl,
        container: candidate.container,
        queue: [],
        enqueued: 0,
        running: false,
        halted: false,
        completed: false,
        results: [],
        cards: [],
        sending: false,
        autoSent: false,
        autoSendTried: false,
        haltReason: null,
      };
      contexts.set(messageKey, ctx);
    }
    const room = MAX_COMMANDS - ctx.enqueued;
    debugScan({ enqueue: commands.length, messageKey, room });
    if (room <= 0) {
      if (hud) hud.toast("Arbiter runs at most 5 commands per assistant message.", "warn");
      return;
    }
    for (const command of commands.slice(0, room)) {
      ctx.queue.push({ ...command, blockText: candidate.text, status: "queued", requestId: null, result: null });
      ctx.enqueued += 1;
    }
    inflightBlocks.add(blockKey);
    // Do not remember the block as executed yet: a send can fail (service
    // restarting, approval timeout) and the user needs it retryable. It is
    // recorded once the service accepts the request, or once it is denied.
    if (commands.length > room && hud) {
      hud.toast("Only the first 5 commands in this message were queued.", "warn");
    }
    void processQueue(ctx);
  }

  async function processQueue(ctx) {
    if (ctx.running || ctx.halted || ctx.completed) return;
    ctx.running = true;

    while (!ctx.halted) {
      const item = ctx.queue.find((entry) => entry.status === "queued");
      if (!item) break;

      if (emergency.engaged) {
        ctx.halted = true;
        ctx.haltReason = "emergency-stop";
        if (hud) hud.toast("Emergency stop is engaged — command was not sent.", "error");
        break;
      }

      if (item.kind === "session_start") {
        item.status = "sending";
        const response = await request(
          "session.request",
          {
            action: "session.start",
            payload: {
              command: item.command,
              runtime: item.runtime,
              cwd: item.cwd || undefined,
              title: item.title || undefined,
              reason: item.reason || undefined,
              access: accessMode,
              source: src({ messageId: ctx.key }),
            },
          },
          20000,
        );

        if (!response.ok || !response.data || !response.data.requestId) {
          item.status = "error";
          ctx.halted = true;
          ctx.haltReason = "send-failed";
          inflightBlocks.delete(executedKey(item.blockText));
          if (hud) hud.toast(response.error || "Could not start the terminal.", "error");
          break;
        }

        const info = response.data;
        rememberExecuted(item.blockText);
        inflightBlocks.delete(executedKey(item.blockText));
        item.requestId = info.requestId;
        item.status = info.status || "submitting";
        const record = {
          requestId: info.requestId,
          sessionId: null,
          meta: { ...item, status: info.status || "submitting" },
          ctx,
          item,
          stdout: "",
          stderr: "",
          terminal: false,
          truncated: false,
          status: info.status || "submitting",
        };
        sessions.set(info.requestId, record);
        if (info.approvalId) approvalToRequest.set(info.approvalId, info.requestId);

        const started = await waitForSessionStart(info.requestId, 600000);
        item.status = started.status;
        if (started.status === "denied") {
          ctx.halted = true;
          ctx.haltReason = "denied";
          break;
        }
        if (started.status === "error" && !record.sessionId) {
          finaliseSession(record, {
            status: "error",
            error: started.error || "The terminal did not start.",
            endedAt: Date.now(),
          });
        }
        continue;
      }

      if (item.kind === "action") {
        await runActionItem(ctx, item);
        continue;
      }

      item.status = "sending";
      note("send", { command: item.command, runtime: item.runtime, access: accessMode, tool: item.tool });
      const response = await request(
        "exec.request",
        {
          request: {
            command: item.command,
            runtime: item.runtime,
            cwd: item.cwd || undefined,
            reason: item.reason || undefined,
            timeoutMs: item.timeoutMs || undefined,
            access: accessMode,
            tool: item.tool || undefined,
            fetch: item.fetch || undefined,
            source: src({ messageId: ctx.key }),
          },
        },
        20000,
      );

      if (!response.ok || !response.data || !response.data.run) {
        item.status = "error";
        ctx.halted = true;
        ctx.haltReason = "send-failed";
        inflightBlocks.delete(executedKey(item.blockText));
        note("send-failed", { error: response.error || "no run in response" });
        if (hud) hud.toast(response.error || "Could not send the command.", "error");
        break;
      }

      const run = response.data.run;
      rememberExecuted(item.blockText);
      inflightBlocks.delete(executedKey(item.blockText));
      item.requestId = run.requestId;
      item.status = run.status || "submitting";
      const record = {
        requestId: run.requestId,
        meta: { ...run },
        ctx,
        item,
        stdout: "",
        stderr: "",
        terminal: false,
        truncated: false,
        status: run.status || "submitting",
      };
      runs.set(run.requestId, record);
      if (run.approvalId) approvalToRequest.set(run.approvalId, run.requestId);
      if (hud) hud.upsertRun(run);

      const result = await waitForTerminal(run.requestId);
      item.status = result.status;
      item.result = result;
      record.terminal = true;
      record.status = result.status;

      if (result.status === "denied") {
        ctx.halted = true;
        ctx.haltReason = "denied";
        break;
      }
    }

    ctx.running = false;
    if (!ctx.queue.some((item) => item.status === "queued")) {
      ctx.completed = true;
      if (!ctx.halted) {
        void finishContext(ctx);
      } else if (ctx.haltReason === "denied" && ctx.results.length) {
        if (hud) hud.toast("Approval denied — remaining commands in this message were not sent.", "info");
        // Tell the AI what happened so it stops retrying a denied command.
        if (settings.autoSendResults) {
          void (async () => {
            await waitForIdle(IDLE_TIMEOUT_MS);
            const ok = await deliverResults(ctx, "auto");
            if (!ok) revealSendOnLastCard(ctx);
          })();
        } else {
          revealSendOnLastCard(ctx);
        }
      }
    }
  }

  async function runActionItem(ctx, item) {
    item.status = "sending";
    const isWrite = FILE_WRITE_ACTIONS.has(item.action);
    // A write may wait for an approval card, which the service gives up on after 5 minutes.
    const timeout = isWrite ? 340000 : item.action === "fs.search" || item.action === "fs.tree" ? 65000 : 35000;
    const payload = isWrite
      ? { ...item.payload, access: accessMode, reason: item.reason || undefined, source: src({ messageId: ctx.key }) }
      : item.payload;
    const response = await request("session.request", { action: item.action, payload }, timeout);
    const frame = response.data;
    let result;
    if (!response.ok || !frame) {
      result = {
        requestId: "act_" + (++actionSeq).toString(36),
        command: item.label || item.action,
        runtime: item.runtime || "tool",
        cwd: item.cwd || "",
        status: "error",
        code: null,
        durationMs: null,
        stdout: "",
        stderr: "",
        error: response.error || "The service did not answer.",
        endedAt: Date.now(),
      };
    } else {
      result = actionResult(item, frame);
    }
    item.status = result.status;
    item.result = result;
    insertResultCard(ctx, result);
    ctx.results.push(result);
  }

  function actionResult(item, frame) {
    const result = {
      requestId: frame.opId || "act_" + (++actionSeq).toString(36),
      command: item.label || item.action,
      runtime: item.runtime || "tool",
      cwd: item.cwd || "",
      status: "done",
      code: 0,
      durationMs: null,
      stdout: "",
      stderr: "",
      error: null,
      truncated: false,
      endedAt: Date.now(),
      action: item.action,
    };

    if (item.action === "session.read") {
      result.code = null;
      result.stdout = typeof frame.stdout === "string" ? frame.stdout : "";
      result.stderr = typeof frame.stderr === "string" ? frame.stderr : "";
      result.truncated = Boolean(frame.truncated);
      return result;
    }

    if (item.action === "session.write" || item.action === "session.stop") {
      const ok = frame.ok !== false;
      if (!ok) {
        result.status = "error";
        result.code = null;
        result.error = frame.reason || frame.message || "The service rejected the request.";
      } else {
        result.stdout =
          item.action === "session.write"
            ? `Input sent to ${frame.sessionId || item.payload.sessionId}.`
            : `Stop requested for ${frame.sessionId || item.payload.sessionId}.`;
      }
      return result;
    }

    if (FILE_WRITE_ACTIONS.has(item.action)) {
      if (frame.ok === false) {
        result.status = frame.denied ? "denied" : "error";
        result.code = null;
        result.error = frame.message || (frame.denied ? "Denied." : "The change was not applied.");
        return result;
      }
      result.stdout = formatToolResult(item.action, frame);
      return result;
    }

    result.stdout = formatToolResult(item.action, frame);
    return result;
  }

  function formatToolResult(action, frame) {
    if (!frame || typeof frame !== "object") return "(no result)";
    if (action === "fs.search") {
      const matches = Array.isArray(frame.matches) ? frame.matches : [];
      const lines = matches.map((match) => {
        const where = `${match.relative || match.path}:${match.line}:${match.column}`;
        const before = Array.isArray(match.before) ? match.before.map((line) => "  " + line) : [];
        const after = Array.isArray(match.after) ? match.after.map((line) => "  " + line) : [];
        return [where, ...before, "> " + (match.text || ""), ...after].join("\n");
      });
      const summary =
        `${matches.length} match(es) in ${frame.filesSearched || 0} file(s)` + (frame.truncated ? " · truncated" : "");
      return clip(lines.join("\n\n") || "(no matches)", 32000) + "\n\n" + summary;
    }
    if (action === "fs.read") {
      if (frame.encoding === "binary") return `${frame.path || ""}\nBinary file (${frame.size || 0} bytes); no text preview.`;
      const range = frame.range ? ` · lines ${frame.range.startLine}-${frame.range.endLine}` : "";
      const total = Number.isFinite(Number(frame.totalLines)) ? ` of ${frame.totalLines}` : "";
      const head = `${frame.path || ""}${range}${range ? total : ""}${frame.truncated ? " · truncated, read a narrower range" : ""}`;
      return clip(`${head}\n${typeof frame.content === "string" ? frame.content : ""}`, 64000);
    }
    if (action === "fs.write" || action === "fs.patch") {
      const bits = [frame.message || (action === "fs.write" ? "Written" : "Patched"), frame.path].filter(Boolean);
      if (Number.isFinite(Number(frame.replacements))) bits.push(`${frame.replacements} replacement(s)`);
      if (Number.isFinite(Number(frame.bytes))) bits.push(`${frame.bytes} bytes`);
      return bits.join(" · ");
    }
    if (action === "fs.tree") {
      const entries = Array.isArray(frame.entries) ? frame.entries : [];
      const lines = entries.map((entry) => {
        const indent = "  ".repeat(Math.max(0, Number(entry.depth) || 0));
        return indent + (entry.type === "directory" ? "[d] " : "") + (entry.relative || entry.name);
      });
      return clip(`${frame.path || ""}\n${lines.join("\n")}` + (frame.truncated ? "\n…truncated" : ""), 32000);
    }
    if (action === "git.status") {
      if (frame.ok === false) return "git: " + (frame.error || "not available");
      const changes = Array.isArray(frame.changes)
        ? frame.changes.map((change) => `${change.status || "?"} ${change.path}`).join("\n")
        : "";
      return [
        "root: " + (frame.root || ""),
        "branch: " + (frame.branch || ""),
        changes || "(clean)",
        frame.diffStat ? "diff:\n" + frame.diffStat : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
    if (action === "system.processes") {
      const list = Array.isArray(frame.processes) ? frame.processes : [];
      const lines = list.map(
        (entry) => `${entry.pid}\t${entry.name}\t${Math.round((Number(entry.memory) || 0) / 1048576)} MB`,
      );
      return clip(lines.join("\n") || "(none)", 32000) + `\n(${list.length})`;
    }
    if (action === "system.ports") {
      const list = Array.isArray(frame.ports) ? frame.ports : [];
      const lines = list.map((entry) => `${entry.address}:${entry.port} pid ${entry.pid}`);
      return clip(lines.join("\n") || "(none)", 32000) + `\n(${list.length})`;
    }
    return clip(JSON.stringify(frame, null, 2), 32000);
  }

  function haltAll(reason) {
    for (const ctx of contexts.values()) {
      if (!ctx.completed && !ctx.halted) {
        ctx.halted = true;
        ctx.haltReason = reason;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Result cards in the conversation                                    */
  /* ------------------------------------------------------------------ */

  function cardInsertPoint(ctx) {
    const container = ctx.container && ctx.container.isConnected ? ctx.container : adapter.getMessagesContainer();
    if (!container) return null;
    const anchor = ctx.messageEl && ctx.messageEl.isConnected && container.contains(ctx.messageEl) ? ctx.messageEl : null;
    if (!anchor) return { container, after: null };
    let row = anchor;
    let depth = 0;
    while (row.parentElement && row.parentElement !== container && depth < 20) {
      row = row.parentElement;
      depth += 1;
    }
    return { container, after: row.parentElement === container ? row : null };
  }

  function insertResultCard(ctx, result) {
    if (!hud) return;
    const existing = resultCards.get(result.requestId);
    if (existing) {
      existing.update(result);
      return;
    }
    let card;
    try {
      card = ArbiterHUD.createResultCard(result, {
        showSend: false,
        onSend: () => sendResultsForContext(ctx),
      });
    } catch (error) {
      console.error("Arbiter: result card failed", error);
      return;
    }
    const point = cardInsertPoint(ctx);
    if (point && point.after && point.after.parentElement === point.container) {
      point.after.insertAdjacentElement("afterend", card.host);
    } else if (point && point.container) {
      point.container.appendChild(card.host);
    } else {
      (document.body || document.documentElement).appendChild(card.host);
    }
    resultCards.set(result.requestId, card);
    ctx.cards.push(card);
  }

  function revealSendOnLastCard(ctx) {
    const card = ctx.cards[ctx.cards.length - 1];
    if (!card) return;
    if (typeof card.setSendVisible === "function") card.setSendVisible(true);
    if (ctx.cards.length > 1 && typeof card.setSendVisible === "function") {
      // Only the final card carries the group action.
      for (const other of ctx.cards.slice(0, -1)) {
        if (typeof other.setSendVisible === "function") other.setSendVisible(false);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Follow-up message back into the chat                                */
  /* ------------------------------------------------------------------ */

  async function waitForIdle(maxMs) {
    const deadline = Date.now() + (maxMs || IDLE_TIMEOUT_MS);
    let quietSince = 0;
    while (Date.now() < deadline) {
      if (!safeIsStreaming()) {
        if (!quietSince) quietSince = Date.now();
        if (Date.now() - quietSince >= 1200) return true;
      } else {
        quietSince = 0;
      }
      await sleep(450);
    }
    return !safeIsStreaming();
  }

  function sendableResults(ctx) {
    return ctx.results.filter((result) => result && result.status !== "cancelled");
  }

  function clipMiddle(value, max) {
    const text = String(value == null ? "" : value);
    if (text.length <= max) return { text, truncated: false, omitted: 0 };
    const head = Math.ceil(max / 2);
    const tail = max - head;
    const omitted = text.length - max;
    return {
      text: `${text.slice(0, head)}\n…[${omitted} chars omitted]…\n${text.slice(text.length - tail)}`,
      truncated: true,
      omitted,
    };
  }

  function formatFollowUp(results) {
    const parts = results.map((result, index) => {
      const runtime = result.tool || result.runtime || "shell";
      const header = [
        `[ARBITER RESULT ${index + 1}/${results.length}]`,
        `status=${statusText(result)}`,
        `runtime=${runtime}`,
      ];
      if (result.requestId) header.push(`id=${clip(result.requestId, 60)}`);
      if (result.code != null) header.push(`exit=${result.code}`);
      if (result.durationMs != null) header.push(`duration=${Math.round(result.durationMs)}ms`);
      if (result.timedOut) header.push("timed_out=yes");
      if (result.truncated) header.push("output_truncated=yes");
      if (result.sessionId) header.push(`session=${result.sessionId}`);

      const lines = [header.join(" ")];
      if (result.cwd) lines.push(`cwd: ${clip(result.cwd, 500)}`);
      lines.push(`command: ${clip(result.command || "(none)", 1600)}`);
      if (result.stdout) {
        const out = clipMiddle(result.stdout, 6000);
        lines.push(`stdout: ${result.stdout.length} chars${out.truncated ? ", middle omitted" : ""}`);
        lines.push(out.text);
      }
      if (result.stderr) {
        const err = clipMiddle(result.stderr, 2200);
        lines.push(`stderr: ${result.stderr.length} chars${err.truncated ? ", middle omitted" : ""}`);
        lines.push(err.text);
      }
      if (!result.stdout && !result.stderr) {
        lines.push(result.error ? `error: ${clip(result.error, 800)}` : "(no output)");
      }
      return lines.join("\n");
    });
    const denied = results.some((result) => result.status === "denied");
    const guidance = denied
      ? "One or more commands were denied by the user or by the current access mode. Do not retry them. If you still need the information, explain why or propose a narrower, safer command, then wait for the user."
      : "Continue the task using this real output. If a result was truncated or is too large to read, ask for a smaller slice (for example `| Select-Object -First 50`, `| head`, or a tighter filter) instead of repeating the command.";
    return [
      "[ARBITER AUTO-RESULT] Real output from the user's machine. Do not fabricate results.",
      "",
      parts.join("\n\n"),
      "",
      `${guidance} Do not repeat this message.`,
    ].join("\n");
  }

  function rememberAutoSend(text) {
    const now = Date.now();
    for (const [key, at] of [...recentAutoSends]) {
      if (now - at > 5 * 60 * 1000) recentAutoSends.delete(key);
    }
    recentAutoSends.set(hashText(text), now);
  }

  async function deliverResults(ctx, mode) {
    if (ctx.sending) return false;
    const results = sendableResults(ctx);
    if (!results.length) {
      if (hud) hud.toast("There is no executed output to send.", "info");
      return false;
    }
    const message = formatFollowUp(results);
    const fingerprint = hashText(message);
    const lastSent = recentAutoSends.get(fingerprint);
    if (lastSent && Date.now() - lastSent < 120000) {
      if (hud) hud.toast("This result was already sent.", "info");
      return true;
    }

    if (mode === "auto") {
      const now = Date.now();
      if (!autoSendWindowStart || now - autoSendWindowStart > AUTO_SEND_WINDOW_MS) {
        autoSendWindowStart = now;
        autoSendCount = 0;
      }
      if (autoSendCount >= AUTO_SEND_MAX) {
        if (hud) hud.toast("Auto-send paused for a while to prevent loops. Use the button on the result card.", "warn");
        return false;
      }
    }

    const composer = adapter.getComposer();
    if (!composer) {
      if (hud) hud.toast("Could not find the chat composer — use Copy on the result card.", "error");
      return false;
    }
    const existing = adapter.readComposer(composer);
    if (existing && existing.trim()) {
      if (hud) {
        hud.toast(
          mode === "auto"
            ? "Auto-send skipped: the composer already has text."
            : "Clear the composer first, then send the result.",
          "warn",
        );
      }
      return false;
    }

    ctx.sending = true;
    try {
      const wrote = adapter.setComposerText(composer, message);
      if (!wrote) {
        if (hud) hud.toast("Could not place the result in the composer.", "error");
        return false;
      }
      await sleep(120);
      adapter.submit(composer);

      let retried = false;
      for (let i = 0; i < 12; i++) {
        await sleep(350);
        const current = adapter.readComposer(composer).trim();
        if (!current) break;
        if (current !== message.trim() && !current.startsWith(message.slice(0, 80))) break;
        if (!retried && i >= 4) {
          retried = true;
          adapter.submit(composer);
        }
      }
      const left = adapter.readComposer(composer).trim();
      if (left && left === message.trim()) {
        if (hud) hud.toast("The message did not send. Use Send result to chat to retry.", "error");
        return false;
      }

      rememberAutoSend(message);
      if (mode === "auto") autoSendCount += 1;
      ctx.autoSent = true;
      for (const card of ctx.cards) {
        if (typeof card.setSendState === "function") card.setSendState("sent");
      }
      if (hud) {
        hud.toast(mode === "auto" ? "Real output sent back to the AI." : "Result sent to the chat.", "success");
      }
      return true;
    } finally {
      ctx.sending = false;
    }
  }

  async function sendResultsForContext(ctx) {
    if (ctx.sending) return false;
    await waitForIdle(12000);
    const ok = await deliverResults(ctx, "manual");
    if (!ok) revealSendOnLastCard(ctx);
    return ok;
  }

  async function finishContext(ctx) {
    if (!ctx.results.length) return;
    if (settings.autoSendResults) {
      await waitForIdle(IDLE_TIMEOUT_MS);
      const ok = await deliverResults(ctx, "auto");
      if (!ok) revealSendOnLastCard(ctx);
    } else {
      revealSendOnLastCard(ctx);
      if (hud) hud.toast("Output ready — use Send result to chat on the card.", "info");
    }
    if (seenBlocks.size > 1200) {
      const keys = [...seenBlocks];
      for (const key of keys.slice(0, keys.length - 800)) seenBlocks.delete(key);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Agent mode + teaching                                               */
  /* ------------------------------------------------------------------ */

  async function setAgentMode(enabled) {
    if (enabled === agentMode) return;
    if (!enabled) {
      setAgentModeState(false);
      writeTabAgentMode(false);
      saveAgentModePreference(false);
      haltAll("agent-off");
      agentModes = { ...agentModes };
      delete agentModes[conversationKey];
      const response = await request("agent.set", { key: conversationKey, enabled: false });
      if (!response.ok && hud) hud.toast(response.error || "Could not update agent mode.", "error");
      if (hud) hud.toast("Agent mode off. Blocks in new replies are ignored.", "info");
      return;
    }

    // Never replay old commands from conversation history. Clearing the invalid
    // set lets a malformed block be retried after the user edits it.
    invalidBlocks.clear();
    baselineScan();
    setAgentModeState(true);
    writeTabAgentMode(true);
    agentModes = { ...agentModes, [conversationKey]: { enabled: true, updatedAt: Date.now() } };
    const response = await request("agent.set", { key: conversationKey, enabled: true });
    if (!response.ok) {
      setAgentModeState(false);
      if (hud) hud.toast(response.error || "Could not enable agent mode.", "error");
      return;
    }
    saveAgentModePreference(true);
    if (!hud) return;
    hud.toast("Agent mode on. Only ```arbiter blocks are executed.", "success");
    if (settings.autoTeach) {
      setTimeout(() => void teachAgent(true), 700);
    }
  }

  async function teachAgent(waitLonger) {
    if (teaching) return { ok: false, error: "Arbiter is already preparing the instructions." };
    const template = String(settings.agentPrompt || settings.agentPromptTemplate || "").trim();
    if (!template) {
      const error = "The agent prompt is empty. Add it in Arbiter settings.";
      if (hud) hud.toast(error, "warn");
      return { ok: false, error };
    }
    if (hud) hud.setTeaching(true);
    teaching = true;
    try {
      await waitForIdle(waitLonger ? 18000 : 3000);
      const composer = adapter.getComposer();
      if (!composer) {
        const error = "Could not find the chat composer on this page.";
        if (hud) hud.toast(error, "error");
        return { ok: false, error };
      }
      if (adapter.readComposer(composer).trim()) {
        const error = "Composer has a draft — send or clear it, then teach again.";
        if (hud) hud.toast(error, "warn");
        composer.focus({ preventScroll: true });
        return { ok: false, error };
      }
      if (!adapter.setComposerText(composer, template)) {
        const error = "Could not load the agent prompt into the composer.";
        if (hud) hud.toast(error, "error");
        return { ok: false, error };
      }
      await sleep(150);
      adapter.submit(composer);
      for (let i = 0; i < 14; i++) {
        await sleep(350);
        if (!adapter.readComposer(composer).trim()) {
          if (hud) hud.toast("Agent prompt sent. The AI can now request commands.", "success");
          return { ok: true };
        }
      }
      const error = "Prompt is loaded but not sent — press Send in the chat.";
      if (hud) hud.toast(error, "warn");
      return { ok: false, error };
    } finally {
      teaching = false;
      if (hud) hud.setTeaching(false);
    }
  }

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== "arbiter.teach") return undefined;
    void teachAgent(true).then(sendResponse, (error) => {
      sendResponse({
        ok: false,
        error: "Could not send the agent prompt: " + String((error && error.message) || error),
      });
    });
    return true;
  });

  /* ------------------------------------------------------------------ */
  /* User actions                                                        */
  /* ------------------------------------------------------------------ */

  async function decide(approvalId, decision, scope) {
    const response = await request("approval.decision", { approvalId, decision, scope });
    if (!response.ok) {
      if (hud) {
        hud.toast(response.error || "Could not send the decision to the service.", "error");
        void request("state.get");
      }
      return;
    }
    if (hud && decision === "deny") hud.toast("Denied. Nothing was executed.", "info");
  }

  async function cancelRun(requestId) {
    const response = await request("exec.cancel", { requestId });
    if (!response.ok) {
      if (hud) hud.toast(response.error || "Could not cancel the command.", "error");
      return;
    }
    const record = runs.get(requestId);
    if (record) {
      record.meta = record.meta || {};
      record.meta.cancelRequested = true;
      if (record.ctx) record.ctx.halted = true;
      if (hud) hud.upsertRun({ ...record.meta, requestId, cancelRequested: true, status: record.status || "running" });
    }
    if (hud) hud.toast("Cancel requested.", "info");
  }

  async function stopSession(sessionId) {
    if (!sessionId) return;
    const response = await request("session.request", {
      action: "session.stop",
      payload: { sessionId, reason: "Stopped from the HUD" },
    });
    if (!response.ok) {
      if (hud) hud.toast(response.error || "Could not stop the terminal.", "error");
      return;
    }
    if (hud) hud.toast("Stop requested for " + sessionId + ".", "info");
  }

  async function stopAll() {
    const active = [...runs.values()].filter(
      (record) => !record.terminal && ["submitting", "queued", "awaiting_approval", "approved", "running"].includes(record.status),
    );
    const activeSessions = [...sessions.values()].filter(
      (record) =>
        !record.terminal &&
        record.sessionId &&
        ["starting", "awaiting_approval", "approved", "running", "stopping"].includes(record.status),
    );
    if (!active.length && !activeSessions.length) {
      if (hud) hud.toast("Nothing is running right now.", "info");
      return;
    }
    for (const record of active) {
      if (record.ctx) record.ctx.halted = true;
      void request("exec.cancel", { requestId: record.requestId });
    }
    for (const record of activeSessions) {
      if (record.ctx) record.ctx.halted = true;
      void request("session.request", {
        action: "session.stop",
        payload: { sessionId: record.sessionId, reason: "Stopped from the HUD" },
      });
    }
    const total = active.length + activeSessions.length;
    if (hud) hud.toast("Stopping " + total + " item" + (total === 1 ? "" : "s") + "…", "warn");
  }

  async function setEmergency(engage) {
    const response = await request("emergency.stop", { engage: Boolean(engage) });
    if (!response.ok) {
      if (hud) hud.toast(response.error || "Could not update the emergency stop.", "error");
      return;
    }
    emergency = { ...emergency, engaged: Boolean(engage), reason: engage ? "User pressed emergency stop" : null };
    if (hud) hud.setEmergency(emergency);
    if (engage) haltAll("emergency-stop");
  }

  async function retryConnection() {
    if (hud) hud.toast("Reconnecting…", "info");
    await request("retry");
  }

  async function openControl() {
    const response = await request("open.control");
    if (!response.ok) {
      if (hud) hud.toast(response.error || "Could not open the control panel.", "error");
    } else if (response.data && response.data.ok === false) {
      if (hud) hud.toast(response.data.error || "Could not open the control panel.", "error");
    }
  }

  async function openOptions() {
    const response = await request("open.options");
    if (!response.ok && hud) hud.toast(response.error || "Could not open settings.", "error");
  }

  /* ------------------------------------------------------------------ */
  /* Navigation + observers                                              */
  /* ------------------------------------------------------------------ */

  function checkNavigation() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const nextId = adapter.getConversationId();
    if (nextId === conversationId) return;
    conversationId = nextId;
    conversationKey = adapter.id + "::" + conversationId;
    candidates.clear();
    // A new conversation is still empty at navigation time; baseline now so a
    // reply arriving inside the 900 ms settle window is not marked as history.
    // Do not baseline again at 900 ms.
    invalidBlocks.clear();
    baselineScan();
    if (port) port.postMessage({ type: "register", site: adapter.id, url: location.href, conversationKey });
    const storedMode = Boolean(agentModes[conversationKey] && agentModes[conversationKey].enabled);
    const tabMode = readTabAgentMode();
    setAgentModeState(storedMode || tabMode);
    if (tabMode && !storedMode) {
      // Keep the background's per-conversation view in step with the tab so the
      // control panel and options page show the real state.
      void request("agent.set", { key: conversationKey, enabled: true });
    }
    setTimeout(() => {
      scan();
    }, 900);
  }

  function startObservers() {
    const observer = new MutationObserver(() => {
      if (!agentMode) return;
      scheduleScan(SCAN_DEBOUNCE_MS);
    });
    try {
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    } catch {
      /* body unavailable; periodic scan still runs */
    }

    periodicTimer = setInterval(() => {
      checkNavigation();
      if (agentMode) scan();
    }, PERIODIC_SCAN_MS);

    window.addEventListener("popstate", checkNavigation);
    window.addEventListener("hashchange", checkNavigation);

    // Establish a baseline before any block can be executed, then again after
    // late-rendered history and SPA hydration settle.
    setTimeout(baselineScan, 1400);
    baselineTimer = setTimeout(() => {
      baselineScan();
      if (agentMode) scan();
    }, 4500);
  }

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */

  connectPort();
  loadExecutedBlocks();
  startObservers();
})();
