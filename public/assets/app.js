import { $, h, toText, toNumber, asArray, clamp, isObject, isTypingTarget, uid } from "./util.js";
import { icon } from "./icons.js";
import {
  basename,
  formatBytes,
  formatDuration,
  formatTime,
  joinPath,
  normalizePathKey,
  normalizeRisk,
  riskLabel,
  kindLabel,
  shortId,
} from "./format.js";
import { toast, copyText, openModal, closeModal, confirmDialog, emptyState, notice, isModalOpen } from "./ui.js";
import { ArbiterSocket } from "./ws.js";
import { renderOverview, renderApprovals, renderRuns, renderFiles, renderHistory, renderSettings } from "./views.js";
import { renderTerminals, normalizeTerminalSession } from "./terminals.js";

const APP_VERSION = "0.1.0";
const DEFAULT_PORT = 17373;
const VIEW_META = {
  overview: { title: "Overview", eyebrow: "Command center" },
  approvals: { title: "Approvals", eyebrow: "Human in the loop" },
  runs: { title: "Runs", eyebrow: "Live execution" },
  terminals: { title: "Terminals", eyebrow: "Persistent sessions" },
  files: { title: "Files", eyebrow: "Read-only browser" },
  history: { title: "History", eyebrow: "Audit trail" },
  settings: { title: "Settings", eyebrow: "Configuration & pairing" },
};
const VIEW_BUILDERS = {
  overview: renderOverview,
  approvals: renderApprovals,
  runs: renderRuns,
  terminals: renderTerminals,
  files: renderFiles,
  history: renderHistory,
  settings: renderSettings,
};
const DEFAULT_CONFIG = {
  autoApproveReadOnly: false,
  defaultAccess: "ask",
  blockCritical: false,
  commandRules: [],
  protectedPaths: [],
  allowedRoots: [],
  projects: [],
  notifications: true,
  defaultTimeoutMs: 120000,
  maxConcurrent: 2,
  theme: "dark",
};
const PREVIEW_LIMIT = 262144;

function initialView() {
  const hash = location.hash.replace(/^#/, "").toLowerCase();
  return VIEW_META[hash] ? hash : "overview";
}

function getClientId() {
  const key = "arbiter.clientId";
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const next = `control-${uid("c").slice(2, 10)}`;
    sessionStorage.setItem(key, next);
    return next;
  } catch {
    return `control-${uid("c").slice(2, 10)}`;
  }
}

const state = {
  boot: null,
  clientId: getClientId(),
  connection: "booting",
  everConnected: false,
  lostNotified: false,
  latency: null,
  server: null,
  protocol: null,
  capabilities: [],
  emergency: { engaged: false, since: null, reason: null, by: null, pending: false },
  config: { ...DEFAULT_CONFIG },
  configPending: false,
  configNotice: "",
  configTimer: 0,
  approvals: new Map(),
  runs: new Map(),
  terminals: new Map(),
  terminalDraft: new Map(),
  terminalForm: { runtime: "powershell", command: "", cwd: "", title: "" },
  defaultRuntime: "",
  terminalError: "",
  outgoingExec: new Map(),
  recent: [],
  activity: [],
  history: { entries: [], loaded: false, loading: false, error: null, query: "", kind: "all", decision: "all", risk: "all", updatedAt: null },
  files: { roots: [], projects: [], path: null, entries: [], loading: false, error: null, updatedAt: null, seq: 0 },
  startup: { enabled: false, known: false, loading: false, pending: false },
  pairHint: false,
  extension: { checking: false, checked: false, available: false, url: "/download/extension.xpi" },
  runsAutoScroll: true,
  pendingOps: new Map(),
  view: initialView(),
  gate: { mode: "loading" },
  reconnect: { attempt: 0, delay: 0 },
};

let socket = null;
let renderQueued = false;
let renderFrame = 0;
let clockTimer = 0;
let startupTimer = 0;
let bootTimer = 0;

function servicePlatform() {
  return state.server?.platform || state.boot?.platform || "win32";
}

function isAbsoluteServicePath(value) {
  return servicePlatform() === "win32"
    ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(value)
    : value.startsWith("/");
}

/* ---------- Context handed to views ---------- */

const ctx = {
  state,
  navigate,
  approve,
  cancelRun,
  copy: (text, label) => copyText(text, { label: label || "Copied to clipboard" }),
  copyToken,
  copyPairingDetails,
  pairExtension,
  runTest,
  openGuide,
  openShortcutHelp,
  refreshApprovals,
  refreshRuns,
  refreshHistory,
  refreshFiles,
  refreshConfig,
  refreshStartup,
  loadFiles,
  openPreview,
  reveal,
  newFolder,
  addProject,
  removeProject,
  addRoot,
  removeRoot,
  addRule,
  removeRule,
  addProtectedPath,
  removeProtectedPath,
  setConfig,
  saveTimeout,
  saveConcurrency,
  setStartup,
  copyMcpSnippet,
  copyRunOutput,
  clearRunOutput,
  setRunsAutoScroll,
  resetEmergency,
  showHistoryDetails,
  probeExtension,
  getMcpSnippet,
  refreshTerminals,
  startTerminal,
  stopTerminal,
  terminalWrite,
  setTerminalDraft,
  setTerminalForm,
  dismissTerminal,
  clearExitedTerminals,
};

/* ---------- Boot / gate ---------- */

async function boot() {
  clearTimeout(bootTimer);
  showGateLoading("Connecting to the local service…");
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("/api/bootstrap", {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!response.ok) throw new Error(`GET /api/bootstrap returned HTTP ${response.status}`);
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("The bootstrap response was not valid JSON.");
    }
    if (!data || typeof data !== "object") throw new Error("The bootstrap response was empty.");

    const port = clamp(Math.trunc(toNumber(data.port, toNumber(location.port, DEFAULT_PORT))), 1, 65535);
    const token = typeof data.token === "string" ? data.token.trim() : "";
    state.boot = {
      token,
      port,
      version: toText(data.version, APP_VERSION),
      platform: toText(data.platform, "win32"),
      protocol: toNumber(data.protocol, 1),
    };
    state.protocol = state.boot.protocol;

    if (!token) {
      showGateLocked({
        title: "This control panel is locked",
        message: "The service responded, but /api/bootstrap did not include a pairing token. The token is stored in the service data directory.",
        mode: "missing-token",
        port,
        openManual: true,
      });
      return;
    }

    startSocket(token, port);
  } catch (error) {
    clearTimeout(timeout);
    const message = error?.name === "AbortError" ? "The request timed out after 8 seconds." : (error?.message || "The local service could not be reached.");
    showGateUnavailable(message);
  }
}

function startSocket(token, port) {
  if (socket) {
    socket.close();
    socket = null;
  }
  state.boot = {
    ...(state.boot || {}),
    token,
    port,
    version: state.boot?.version || APP_VERSION,
    platform: state.boot?.platform || "win32",
    protocol: state.boot?.protocol || 1,
  };
  state.connection = "connecting";
  updateGateConnecting(0, 0);

  socket = new ArbiterSocket({
    token,
    port,
    clientId: state.clientId,
    clientVersion: APP_VERSION,
    onStatus: handleSocketStatus,
    onLatency: (latency) => {
      state.latency = latency;
      updateConnectionChrome();
    },
    onMessage: (msg) => {
      try {
        handleMessage(msg);
      } catch (error) {
        console.error("Arbiter message handler failed", error);
      }
    },
  });
  socket.connect();
}

function handleSocketStatus(kind, detail = {}) {
  if (kind === "connected") {
    state.connection = "connected";
    state.reconnect = { attempt: 0, delay: 0 };
    return;
  }
  if (kind === "authenticating") {
    state.connection = "authenticating";
    if (!state.everConnected) updateGateConnecting(0, 0, "Authenticating token…");
    return;
  }
  if (kind === "connecting") {
    state.connection = "connecting";
    if (!state.everConnected) showGateLoading("Opening the local control channel…", true);
    return;
  }
  if (kind === "reconnecting") {
    state.connection = "reconnecting";
    state.reconnect = { attempt: toNumber(detail.attempt, 0), delay: toNumber(detail.delay, 0) };
    if (!state.everConnected) updateGateConnecting(state.reconnect.attempt, state.reconnect.delay);
    if (state.everConnected) {
      if (!state.lostNotified) {
        state.lostNotified = true;
        toast({ tone: "warning", title: "Connection lost", message: "Reconnecting to the Arbiter service with exponential backoff.", timeout: 7000 });
      }
      scheduleRender();
    }
    return;
  }
  if (kind === "offline") {
    state.connection = "offline";
    if (!state.everConnected) {
      showGateUnavailable(detail.message || "The WebSocket control channel could not be opened.", true);
    } else {
      if (!state.lostNotified) {
        state.lostNotified = true;
        toast({ tone: "warning", title: "Connection lost", message: "The control channel closed. Retrying automatically.", timeout: 7000 });
      }
      scheduleRender();
    }
    return;
  }
  if (kind === "fatal") {
    state.connection = "fatal";
    if (detail.code === "bad-token") {
      showGateLocked({
        title: "Pairing token rejected",
        message: toText(detail.message, "The service rejected this token. It may have rotated. Copy the current token and try again."),
        mode: "bad-token",
        port: state.boot?.port || DEFAULT_PORT,
        openManual: true,
        errorDetail: "hello.error · bad-token",
      });
    } else if (detail.code === "protocol") {
      showGateLocked({
        title: "Protocol mismatch",
        message: toText(detail.message, "This control panel speaks Arbiter protocol 1. Update the service or the panel so both use the same protocol version."),
        mode: "protocol",
        port: state.boot?.port || DEFAULT_PORT,
        openManual: false,
        errorDetail: "hello.error · protocol",
      });
    } else {
      showGateUnavailable(toText(detail.message, `Handshake failed${detail.code ? ` (${detail.code})` : ""}.`), false, "Pairing failed");
    }
    return;
  }
}

function showGateLoading(message = "Connecting to the local service…", soft = false) {
  state.gate = { mode: "loading" };
  $("#app-frame")?.setAttribute("hidden", "");
  const content = $("#gate-content");
  if (!content) return;
  const gate = $("#gate");
  gate?.removeAttribute("hidden");
  const node = h("div", { class: "gate-loading" },
    gateBrand(),
    h("span", { class: "spinner spinner-lg", "aria-hidden": "true" }),
    h("h1", { id: "gate-title", text: soft ? "Reconnecting to Arbiter" : "Starting Arbiter" }),
    h("p", { text: message }),
    h("p", { class: "gate-footnote", text: "Human-approved execution for AI. The service binds to 127.0.0.1 only." }),
  );
  content.replaceChildren(node);
}

function gateBrand() {
  return h("div", { class: "gate-brand" },
    h("span", { class: "gate-mark", "aria-hidden": "true" },
      h("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2.1", "stroke-linecap": "round", "stroke-linejoin": "round" },
        h("path", { d: "M12 2.5 20.5 6v5.5c0 5.2-3.1 8.6-8.5 10-5.4-1.4-8.5-4.8-8.5-10V6L12 2.5Z" }),
        h("path", { d: "M8 11.5h8M12 8.5v6.2" }),
        h("circle", { cx: "12", cy: "15.5", r: "1.3", fill: "currentColor", stroke: "none" }),
      ),
    ),
    h("span", null,
      h("span", { class: "gate-brand-name", text: "Arbiter" }),
      h("span", { class: "gate-brand-tag", text: "Human-approved execution for AI" }),
    ),
  );
}

function updateGateConnecting(attempt, delay, title) {
  if (state.everConnected) return;
  if (state.gate.mode !== "loading") return;
  const content = $("#gate-content");
  if (!content) return;
  const status = attempt > 0
    ? `Attempt ${attempt + 1}${delay ? ` · retrying in ${(delay / 1000).toFixed(1)}s` : ""}`
    : "Opening the WebSocket control channel…";
  const h1 = content.querySelector("h1");
  const p = content.querySelector(".gate-loading p");
  if (h1 && title) h1.textContent = title;
  if (p) p.textContent = status;
}

function showGateUnavailable(message, retrying = false, title = "The Arbiter service is not reachable") {
  state.gate = { mode: "unavailable" };
  $("#app-frame")?.setAttribute("hidden", "");
  $("#gate")?.removeAttribute("hidden");
  const content = $("#gate-content");
  if (!content) return;
  const port = state.boot?.port || toNumber(location.port, DEFAULT_PORT) || DEFAULT_PORT;
  const actions = h("div", { class: "gate-actions" },
    h("button", { type: "button", class: "btn btn-primary", onClick: () => boot() }, icon("refresh", { size: 14 }), "Retry connection"),
    h("button", { type: "button", class: "btn", onClick: () => location.reload() }, "Reload panel"),
  );
  content.replaceChildren(
    gateBrand(),
    h("span", { class: "gate-icon is-danger", "aria-hidden": "true" }, icon("wifiOff", { size: 22 })),
    h("h1", { id: "gate-title", text: title }),
    h("p", { class: "gate-lead", text: message }),
    h("ol", { class: "gate-steps" },
      h("li", null, "Start the service from the Arbiter checkout with ", h("code", { text: "npm start" }), "."),
      h("li", null, "Confirm it is listening on ", h("code", { text: `http://127.0.0.1:${port}/` }), " and that no firewall or proxy is intercepting localhost."),
      h("li", null, "Retry here. If this page was open before a restart, a full reload also works."),
    ),
    h("div", { class: "gate-error", text: `GET /api/bootstrap · ${message}` }),
    retrying ? h("p", { class: "gate-footnote", text: "Automatic WebSocket reconnect is still running in the background." }) : null,
    actions,
    manualPairForm(port, false),
    h("p", { class: "gate-footnote", text: "The token is never placed in a URL. It is sent only in the first WebSocket frame." }),
  );
}

function showGateLocked({ title, message, mode, port, openManual = true, errorDetail = "" }) {
  state.gate = { mode };
  $("#app-frame")?.setAttribute("hidden", "");
  $("#gate")?.removeAttribute("hidden");
  const content = $("#gate-content");
  if (!content) return;
  const isWindows = (state.boot?.platform || "win32") === "win32";
  const tokenPath = isWindows ? "%USERPROFILE%\\.arbiter\\config.json" : "~/.arbiter/config.json";
  const actions = h("div", { class: "gate-actions" },
    h("button", { type: "button", class: "btn btn-primary", onClick: () => boot() }, icon("refresh", { size: 14 }), "Retry bootstrap"),
    h("button", { type: "button", class: "btn", onClick: () => location.reload() }, "Reload panel"),
  );
  content.replaceChildren(
    gateBrand(),
    h("span", { class: "gate-icon is-cyan", "aria-hidden": "true" }, icon("lock", { size: 22 })),
    h("h1", { id: "gate-title", text: title }),
    h("p", { class: "gate-lead", text: message }),
    h("ol", { class: "gate-steps" },
      h("li", null, "Open ", h("code", { text: tokenPath }), " for this user account."),
      h("li", null, "Copy the current ", h("code", { text: "token" }), " value and confirm the service port (default ", h("code", { text: String(port) }), ")."),
      h("li", null, "Paste both below. The token stays in memory for this tab and is never added to the URL."),
    ),
    errorDetail ? h("div", { class: "gate-error", text: errorDetail }) : null,
    actions,
    manualPairForm(port, openManual),
    h("p", { class: "gate-footnote", text: "Pair your browser extension from Settings after the control panel connects." }),
  );
}

function manualPairForm(port, open = false) {
  const tokenInput = h("input", {
    class: "input input-mono",
    name: "token",
    type: "password",
    placeholder: "Paste pairing token",
    autocomplete: "off",
    spellcheck: "false",
    required: true,
    "aria-label": "Pairing token",
  });
  const portInput = h("input", {
    class: "input input-mono",
    name: "port",
    type: "number",
    min: "1",
    max: "65535",
    value: String(port || DEFAULT_PORT),
    "aria-label": "Service port",
    required: true,
  });
  const toggle = h("button", { type: "button", class: "btn btn-sm", onClick: () => {
    tokenInput.type = tokenInput.type === "password" ? "text" : "password";
    toggle.textContent = tokenInput.type === "password" ? "Show token" : "Hide token";
  } }, "Show token");

  const form = h("form", { class: "gate-form" },
    h("div", { class: "field" }, h("label", { class: "field-label", text: "Pairing token" }), h("div", { class: "field-control" }, tokenInput, toggle)),
    h("div", { class: "field" }, h("label", { class: "field-label", text: "Service port" }), h("div", { class: "field-control" }, portInput)),
    h("div", { class: "field-control" },
      h("button", { type: "submit", class: "btn btn-primary btn-sm" }, icon("link", { size: 13 }), "Connect"),
    ),
    h("p", { class: "gate-form-note", text: "Use a token from the same Arbiter data directory. Manual tokens exist only in this tab’s memory." }),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const token = tokenInput.value.trim();
    const nextPort = clamp(Math.trunc(toNumber(portInput.value, DEFAULT_PORT)), 1, 65535);
    if (!token) {
      tokenInput.focus();
      return;
    }
    showGateLoading("Authenticating the manual token…");
    startSocket(token, nextPort);
  });

  return h("details", { class: "gate-manual", open: open || undefined },
    h("summary", { text: "Enter token and port manually" }),
    form,
  );
}

function hideGateAndShowApp() {
  $("#gate")?.setAttribute("hidden", "");
  $("#app-frame")?.removeAttribute("hidden");
}

/* ---------- Sync / normalization ---------- */

function normalizeConfig(raw) {
  const source = isObject(raw) ? raw : {};
  return {
    autoApproveReadOnly: Boolean(source.autoApproveReadOnly ?? DEFAULT_CONFIG.autoApproveReadOnly),
    defaultAccess: ["ask", "read", "full"].includes(source.defaultAccess) ? source.defaultAccess : DEFAULT_CONFIG.defaultAccess,
    blockCritical: source.blockCritical === true,
    commandRules: asArray(source.commandRules)
      .filter((item) => isObject(item) && (item.effect === "allow" || item.effect === "deny") && typeof item.pattern === "string" && item.pattern.trim())
      .map((item) => ({ effect: item.effect, pattern: item.pattern.trim() })),
    protectedPaths: asArray(source.protectedPaths).filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()),
    allowedRoots: asArray(source.allowedRoots).filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()),
    projects: asArray(source.projects).filter((item) => isObject(item) && typeof item.path === "string" && item.path.trim()).map((item) => ({
      name: toText(item.name, basename(item.path)),
      path: item.path.trim(),
    })),
    notifications: source.notifications !== false,
    defaultTimeoutMs: clamp(Math.trunc(toNumber(source.defaultTimeoutMs, DEFAULT_CONFIG.defaultTimeoutMs)), 1000, 1800000),
    maxConcurrent: clamp(Math.trunc(toNumber(source.maxConcurrent, DEFAULT_CONFIG.maxConcurrent)), 1, 16),
    theme: toText(source.theme, "dark"),
  };
}

function normalizeEmergency(raw) {
  const source = isObject(raw) ? raw : {};
  return {
    engaged: Boolean(source.engaged),
    since: toNumber(source.since),
    reason: typeof source.reason === "string" ? source.reason : null,
    by: typeof source.by === "string" ? source.by : null,
    pending: false,
  };
}

function normalizeApproval(raw) {
  if (!isObject(raw)) return null;
  const approvalId = toText(raw.approvalId || raw.id);
  if (!approvalId) return null;
  const kind = toText(raw.kind, "exec");
  const previous = state.approvals.get(approvalId);
  return {
    approvalId,
    requestId: toText(raw.requestId || previous?.requestId),
    kind,
    title: toText(raw.title, previous?.title),
    command: typeof raw.command === "string" ? raw.command : previous?.command,
    runtime: toText(raw.runtime, previous?.runtime),
    cwd: toText(raw.cwd, previous?.cwd),
    path: toText(raw.path, previous?.path),
    targetPath: toText(raw.targetPath, previous?.targetPath),
    bytes: toNumber(raw.bytes, previous?.bytes ?? null),
    reason: toText(raw.reason, previous?.reason),
    source: isObject(raw.source) ? raw.source : (previous?.source || {}),
    risk: normalizeRisk(raw.risk || previous?.risk),
    createdAt: toNumber(raw.createdAt, previous?.createdAt ?? Date.now()),
    expiresAt: toNumber(raw.expiresAt, previous?.expiresAt ?? null),
    pendingDecision: previous?.pendingDecision || null,
  };
}

function normalizeRun(raw, existing = null) {
  const source = isObject(raw) ? raw : {};
  const requestId = toText(source.requestId || source.id || existing?.requestId);
  if (!requestId) return null;
  const outgoing = state.outgoingExec.get(requestId) || {};
  let status = toText(source.status, existing?.status || (source.startedAt ? "running" : "pending")).toLowerCase();
  if (status === "pending_approval" || status === "queued") status = "pending";
  if (status === "approved") status = source.startedAt ? "running" : "approved";
  if (status === "completed" || status === "complete" || status === "success") status = "done";
  if (status === "cancelled" || status === "canceled") status = "done";
  const rawOutput = source.output ?? source.combinedOutput;
  return {
    requestId,
    command: toText(source.command, existing?.command || outgoing.command),
    runtime: toText(source.runtime, existing?.runtime || outgoing.runtime || state.defaultRuntime || "powershell"),
    cwd: toText(source.cwd, existing?.cwd || outgoing.cwd),
    status,
    code: source.code !== undefined ? toNumber(source.code) : existing?.code ?? null,
    signal: source.signal ?? existing?.signal ?? null,
    timedOut: Boolean(source.timedOut ?? existing?.timedOut),
    cancelled: Boolean(source.cancelled ?? source.canceled ?? existing?.cancelled),
    truncated: Boolean(source.truncated ?? existing?.truncated),
    durationMs: toNumber(source.durationMs, existing?.durationMs ?? null),
    pid: toNumber(source.pid, existing?.pid ?? null),
    startedAt: toNumber(source.startedAt, existing?.startedAt ?? null),
    endedAt: toNumber(source.endedAt, existing?.endedAt ?? null),
    createdAt: toNumber(source.createdAt, existing?.createdAt ?? Date.now()),
    approvalId: toText(source.approvalId, existing?.approvalId || ""),
    message: toText(source.message, existing?.message || ""),
    output: typeof rawOutput === "string" ? rawOutput : (existing?.output || ""),
    stdoutBytes: toNumber(source.stdoutBytes, existing?.stdoutBytes ?? 0),
    stderrBytes: toNumber(source.stderrBytes, existing?.stderrBytes ?? 0),
    seq: toNumber(source.seq, existing?.seq ?? 0),
    cancelRequested: Boolean(existing?.cancelRequested),
    uiTruncated: Boolean(existing?.uiTruncated),
  };
}

function normalizeActivity(raw) {
  if (!isObject(raw)) return null;
  const type = toText(raw.type);
  const kind = toText(raw.kind, type.replace(/\.(request|result|started|output|exit|error|state)$/, "") || "exec");
  const status = toText(raw.status || raw.decision || (type.includes("exit") ? "done" : type.includes("error") ? "error" : type.includes("started") ? "running" : ""));
  const ts = toNumber(raw.ts, toNumber(raw.at, toNumber(raw.createdAt, Date.now())));
  const text = toText(raw.text || raw.command || raw.path || raw.targetPath || raw.title || raw.message);
  return {
    id: toText(raw.id || `${ts}:${type}:${text}`),
    ts,
    kind,
    text,
    title: toText(raw.title),
    command: toText(raw.command),
    path: toText(raw.path),
    status,
    decision: toText(raw.decision),
    risk: raw.risk ? normalizeRisk(raw.risk) : null,
    tone: toText(raw.tone),
  };
}

function pushActivity(entry) {
  const item = {
    id: entry.id || uid("act"),
    ts: entry.ts || Date.now(),
    kind: entry.kind || "exec",
    text: entry.text || "",
    title: entry.title || "",
    command: entry.command || "",
    path: entry.path || "",
    status: entry.status || "",
    decision: entry.decision || "",
    risk: entry.risk || null,
    tone: entry.tone || "",
  };
  state.activity.unshift(item);
  if (state.activity.length > 16) state.activity.length = 16;
}

function syncFromHello(msg) {
  state.server = isObject(msg.server) ? msg.server : state.server;
  state.protocol = toNumber(msg.protocol, state.protocol ?? 1);
  state.capabilities = asArray(msg.capabilities).filter((item) => typeof item === "string");
  state.defaultRuntime = typeof msg.defaultRuntime === "string" ? msg.defaultRuntime : "";
  // Keep the "new terminal" picker on a runtime this machine really has
  // (bash on Linux, PowerShell on Windows) instead of a hard-coded default.
  if (state.defaultRuntime && !state.capabilities.includes(state.terminalForm.runtime)) {
    state.terminalForm.runtime = state.defaultRuntime;
  }
  state.emergency = normalizeEmergency(msg.emergency);
  state.config = normalizeConfig({ ...state.config, ...(isObject(msg.config) ? msg.config : {}) });
  if (state.boot) {
    state.boot.version = toText(state.server?.version, state.boot.version);
    state.boot.platform = toText(state.server?.platform, state.boot.platform);
    state.boot.port = toNumber(state.server?.port, state.boot.port);
    state.boot.protocol = state.protocol;
  }

  state.approvals.clear();
  for (const raw of asArray(msg.pendingApprovals)) {
    const approval = normalizeApproval(raw);
    if (approval) state.approvals.set(approval.approvalId, approval);
  }

  const preserved = new Map();
  for (const [id, run] of state.runs) {
    if (["done", "error", "denied"].includes(run.status) || run.cancelled) preserved.set(id, run);
  }
  state.runs = preserved;
  for (const raw of asArray(msg.running)) {
    const run = normalizeRun(raw, state.runs.get(toText(raw.requestId || raw.id)));
    if (run) state.runs.set(run.requestId, run);
  }

  state.recent = asArray(msg.recent).map(normalizeActivity).filter(Boolean).slice(0, 30);
  const wasReconnect = state.lostNotified;
  state.connection = "connected";
  state.everConnected = true;
  state.lostNotified = false;
  hideGateAndShowApp();
  renderNow();
  if (state.view === "history" && !state.history.loaded) refreshHistory();
  if (!state.extension.checked && !state.extension.checking) probeExtension();

  if (wasReconnect) {
    toast({ tone: "success", title: "Reconnected", message: "Pending approvals, runs, and recent activity are resynced.", timeout: 4500 });
  }

  sendSafe("approvals.list");
  sendSafe("runs.list");
  sendSafe("history.list", { limit: 100 });
  sendSafe("config.get");
  sendSafe("startup.get");
  sendSafe("fs.roots");
  sendSafe("project.list");
}

/* ---------- Incoming messages ---------- */

function handleMessage(msg) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "hello.ok") {
    syncFromHello(msg);
    return;
  }
  if (msg.type === "pong" || msg.type === "hello.error") return;

  const consumedByOp = settlePendingOp(msg);

  switch (msg.type) {
    case "emergency.state": {
      const wasEngaged = state.emergency.engaged;
      state.emergency = normalizeEmergency(msg);
      if (state.emergency.engaged && !wasEngaged) {
        pushActivity({ kind: "emergency", text: "Emergency stop engaged", status: "error", tone: "danger" });
        toast({
          tone: "error",
          title: "Emergency stop engaged",
          message: "Every process tree has been terminated and new work is blocked until you reset.",
          timeout: 9000,
          actions: [{ label: "Reset", onClick: () => resetEmergency() }],
        });
      } else if (!state.emergency.engaged && wasEngaged) {
        pushActivity({ kind: "emergency", text: "Emergency stop reset", status: "success", tone: "lime" });
        toast({ tone: "success", title: "Emergency stop reset", message: "New approvals and commands are allowed again.", timeout: 5000 });
      }
      scheduleRender();
      break;
    }

    case "approval.request": {
      const approval = normalizeApproval(msg);
      if (!approval) break;
      const existing = state.approvals.has(approval.approvalId);
      state.approvals.set(approval.approvalId, approval);
      if (!existing) {
        pushActivity({
          kind: approval.kind,
          text: approval.command || approval.path || approval.title,
          command: approval.command,
          path: approval.path,
          status: "pending",
          risk: approval.risk,
          tone: "amber",
        });
        toast({
          tone: "warning",
          title: "Approval required",
          message: `${approval.title || "Request"} · ${riskLabel(approval.risk.level)} risk${approval.command ? ` · ${String(approval.command).slice(0, 80)}` : approval.path ? ` · ${approval.path}` : ""} · ${state.approvals.size} pending`,
          timeout: 10000,
          actions: [{ label: "Review", onClick: () => navigate("approvals") }],
        });
      }
      scheduleRender();
      break;
    }

    case "approval.resolved": {
      const approval = state.approvals.get(toText(msg.approvalId));
      state.approvals.delete(toText(msg.approvalId));
      const decision = toText(msg.decision).toLowerCase();
      const approved = decision === "approve" || decision === "approved";
      pushActivity({
        kind: approval?.kind || "approval",
        text: approval?.command || approval?.path || approval?.title || `Approval ${decision}`,
        status: approved ? "approved" : "denied",
        decision,
        risk: approval?.risk || null,
        tone: approved ? "lime" : "danger",
      });
      toast({
        tone: approved ? "success" : "warning",
        title: approved ? "Approval granted" : "Approval denied",
        message: `${approval?.title || "Request"}${msg.by ? ` · by ${msg.by}` : ""}${msg.scope ? ` · ${msg.scope}` : ""}`,
        timeout: 5000,
      });
      scheduleRender();
      if (approved) {
        window.setTimeout(() => {
          sendSafe("fs.roots");
          sendSafe("project.list");
          if (state.view === "files" && state.files.path) loadFiles(state.files.path, { quiet: true });
        }, 650);
      }
      break;
    }

    case "exec.queued": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      const run = ensureRun(requestId);
      const status = toText(msg.status, "pending_approval");
      run.status = status === "pending_approval" ? "pending" : status === "approved" ? "approved" : status;
      run.approvalId = toText(msg.approvalId, run.approvalId);
      if (status === "approved") {
        pushActivity({ kind: "exec", text: run.command, command: run.command, status: "approved", tone: "cyan" });
      }
      scheduleRender();
      break;
    }

    case "exec.started": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      const run = ensureRun(requestId);
      run.status = "running";
      run.pid = toNumber(msg.pid, run.pid);
      run.startedAt = toNumber(msg.startedAt, Date.now());
      run.runtime = toText(msg.runtime, run.runtime);
      pushActivity({ kind: "exec", text: run.command, command: run.command, status: "running", tone: "cyan" });
      scheduleRender();
      break;
    }

    case "exec.output": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      appendRunOutput(requestId, toText(msg.data), toText(msg.stream, "stdout"), toNumber(msg.seq, 0));
      break;
    }

    case "exec.exit": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      const run = ensureRun(requestId);
      const durationMs = toNumber(msg.durationMs);
      run.status = "done";
      run.code = msg.code !== undefined ? toNumber(msg.code) : null;
      run.signal = msg.signal ?? null;
      run.timedOut = Boolean(msg.timedOut);
      run.cancelled = Boolean(msg.cancelled ?? msg.canceled);
      run.truncated = Boolean(msg.truncated);
      run.durationMs = durationMs;
      run.pid = toNumber(msg.pid, run.pid);
      run.endedAt = run.startedAt && durationMs !== null ? run.startedAt + durationMs : Date.now();
      state.outgoingExec.delete(requestId);
      pushActivity({
        kind: "exec",
        text: run.command,
        command: run.command,
        status: run.cancelled ? "cancelled" : run.code === 0 ? "success" : "error",
        tone: run.cancelled || run.timedOut ? "amber" : run.code === 0 ? "lime" : "danger",
      });
      const title = run.cancelled ? "Command cancelled" : run.timedOut ? "Command timed out" : run.code === 0 ? "Command finished" : "Command failed";
      toast({
        tone: run.cancelled || run.timedOut ? "warning" : run.code === 0 ? "success" : "error",
        title: `${title} · ${run.cancelled ? "cancelled" : `exit ${run.code ?? "?"}`}`,
        message: `${String(run.command || "Command").slice(0, 100)}${durationMs !== null ? ` · ${formatDuration(durationMs)}` : ""}${run.truncated ? " · output truncated" : ""}`,
        timeout: 6500,
      });
      scheduleRender();
      break;
    }

    case "exec.error": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      const run = ensureRun(requestId);
      run.status = "error";
      run.message = toText(msg.message, "The process could not be started.");
      run.endedAt = Date.now();
      state.outgoingExec.delete(requestId);
      pushActivity({ kind: "exec", text: run.command || run.message, command: run.command, status: "error", tone: "danger" });
      toast({ tone: "error", title: "Execution error", message: run.message, timeout: 8000 });
      scheduleRender();
      break;
    }

    case "session.queued": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      const existing = [...state.terminals.values()].find((session) => session.requestId === requestId);
      if (!existing) {
        state.terminals.set(requestId, {
          sessionId: requestId,
          requestId,
          title: "Terminal request",
          command: "",
          runtime: state.defaultRuntime || "powershell",
          status: "pending",
          startedAt: Date.now(),
          chunks: [],
          finished: false,
          draft: true,
        });
      } else {
        existing.status = "pending";
        existing.approvalId = toText(msg.approvalId) || existing.approvalId;
      }
      scheduleRender();
      break;
    }

    case "session.started": {
      const sessionId = toText(msg.sessionId);
      if (!sessionId) break;
      const session = normalizeTerminalSession(msg);
      const pending = [...state.terminals.entries()].find(([, value]) => value.requestId && value.requestId === session.requestId);
      if (pending) state.terminals.delete(pending[0]);
      state.terminals.set(sessionId, session);
      pushActivity({ kind: "session", text: session.command || session.title, command: session.command, status: "running", tone: "cyan" });
      toast({ tone: "success", title: "Terminal started", message: `${session.title} · PID ${session.pid ?? "?"}`, timeout: 4500 });
      scheduleRender();
      break;
    }

    case "session.output": {
      const sessionId = toText(msg.sessionId);
      if (!sessionId) break;
      const session = state.terminals.get(sessionId);
      if (!session) break;
      const data = toText(msg.data);
      if (!data) break;
      const chunks = session.chunks || (session.chunks = []);
      const last = chunks[chunks.length - 1];
      if (last && last.stream === toText(msg.stream, "stdout")) last.data += data;
      else chunks.push({ stream: toText(msg.stream, "stdout"), data });
      let total = 0;
      for (let i = chunks.length - 1; i >= 0; i -= 1) {
        total += chunks[i].data.length;
        if (total > 300000) {
          chunks.splice(0, i - 1);
          break;
        }
      }
      session.lastActivityAt = Date.now();
      if (state.view === "terminals") scheduleRender();
      break;
    }

    case "session.input": {
      const sessionId = toText(msg.sessionId);
      if (!sessionId) break;
      const session = state.terminals.get(sessionId);
      if (!session) break;
      const chunks = session.chunks || (session.chunks = []);
      chunks.push({ stream: "input", data: `\n> ${toText(msg.data)}\n` });
      scheduleRender();
      break;
    }

    case "session.stopping": {
      const sessionId = toText(msg.sessionId);
      if (!sessionId) break;
      const session = state.terminals.get(sessionId);
      if (session) session.status = "stopping";
      scheduleRender();
      break;
    }

    case "session.exit": {
      const sessionId = toText(msg.sessionId);
      if (!sessionId) break;
      const session = state.terminals.get(sessionId);
      if (!session) break;
      session.finished = true;
      session.status = "exited";
      session.code = msg.code !== undefined && msg.code !== null ? toNumber(msg.code) : null;
      session.signal = msg.signal ?? null;
      session.cancelled = Boolean(msg.cancelled ?? msg.canceled);
      session.endedAt = Date.now();
      session.durationMs = toNumber(msg.durationMs);
      session.outputBytes = toNumber(msg.outputBytes, session.outputBytes);
      session.truncated = Boolean(msg.truncated);
      const note = session.cancelled ? "Stopped" : session.code === 0 ? "Exited cleanly" : `Exited with code ${session.code ?? "?"}`;
      toast({
        tone: session.cancelled || session.code !== 0 ? "warning" : "success",
        title: "Terminal closed",
        message: `${session.title} · ${note}`,
        timeout: 5000,
      });
      scheduleRender();
      break;
    }

    case "session.denied": {
      const requestId = toText(msg.requestId);
      const pendingId = [...state.terminals.entries()].find(([, value]) => value.requestId === requestId)?.[0];
      if (pendingId) state.terminals.delete(pendingId);
      state.terminalError = toText(msg.message, "The terminal request was denied.");
      toast({ tone: "warning", title: "Terminal denied", message: state.terminalError, timeout: 7000 });
      scheduleRender();
      break;
    }

    case "session.error": {
      const requestId = toText(msg.requestId);
      const pendingId = [...state.terminals.entries()].find(([, value]) => value.requestId === requestId)?.[0];
      if (pendingId) state.terminals.delete(pendingId);
      state.terminalError = toText(msg.message, "The terminal could not be started.");
      toast({ tone: "error", title: "Terminal error", message: state.terminalError, timeout: 8000 });
      scheduleRender();
      break;
    }

    case "exec.denied": {
      const requestId = toText(msg.requestId);
      if (!requestId) break;
      const run = ensureRun(requestId);
      run.status = "denied";
      run.message = toText(msg.message, toText(msg.reason, "Denied"));
      run.reason = toText(msg.reason);
      run.endedAt = Date.now();
      state.outgoingExec.delete(requestId);
      pushActivity({ kind: "exec", text: run.command || run.message, command: run.command, status: "denied", tone: "danger" });
      const reasonText = run.reason === "emergency-stop" ? "The emergency stop is engaged." : run.reason === "busy" ? "The service is at its concurrency limit." : run.message;
      toast({ tone: "error", title: "Command denied", message: reasonText, timeout: 8000 });
      scheduleRender();
      break;
    }

    case "fs.roots.result": {
      applyRootsResult(msg);
      break;
    }

    case "project.list.result": {
      applyProjectList(msg);
      break;
    }

    case "config.result": {
      const rawConfig = isObject(msg.config) ? msg.config : isObject(msg.patch) ? msg.patch : msg;
      const next = normalizeConfig({ ...state.config, ...rawConfig });
      const rootsChanged = JSON.stringify(next.allowedRoots) !== JSON.stringify(state.config.allowedRoots);
      state.config = next;
      state.configPending = false;
      clearTimeout(state.configTimer);
      if (state.configNotice) {
        toast({ tone: "success", title: state.configNotice, timeout: 3500 });
        state.configNotice = "";
      }
      if (rootsChanged) sendSafe("fs.roots");
      scheduleRender();
      break;
    }

    case "startup.result": {
      const wasPending = state.startup.pending;
      state.startup.enabled = Boolean(msg.enabled ?? msg.startup?.enabled);
      state.startup.known = true;
      state.startup.pending = false;
      state.startup.loading = false;
      clearTimeout(startupTimer);
      if (wasPending) toast({ tone: "success", title: "Startup setting updated", message: state.startup.enabled ? "Arbiter will launch at sign-in." : "Arbiter will no longer launch at sign-in.", timeout: 4000 });
      scheduleRender();
      break;
    }

    case "approvals.list.result": {
      state.approvals.clear();
      for (const raw of asArray(msg.approvals || msg.pendingApprovals || msg.items)) {
        const approval = normalizeApproval(raw);
        if (approval) state.approvals.set(approval.approvalId, approval);
      }
      scheduleRender();
      break;
    }

    case "runs.list.result": {
      for (const raw of asArray(msg.runs || msg.running || msg.items)) {
        const requestId = toText(raw?.requestId || raw?.id);
        if (!requestId) continue;
        const merged = normalizeRun(raw, state.runs.get(requestId));
        if (merged) state.runs.set(requestId, merged);
      }
      scheduleRender();
      break;
    }

    case "history.list.result": {
      state.history.entries = asArray(msg.entries || msg.history || msg.items).filter(isObject);
      state.history.loaded = true;
      state.history.loading = false;
      state.history.error = null;
      state.history.updatedAt = Date.now();
      scheduleRender();
      break;
    }

    default: {
      if (msg.type === "startup.error") {
        state.startup.pending = false;
        clearTimeout(startupTimer);
        scheduleRender();
      }
      if (msg.type === "config.error") {
        state.configPending = false;
        state.configNotice = "";
        clearTimeout(state.configTimer);
        sendSafe("config.get");
        scheduleRender();
      }
      if (msg.type === "history.error") {
        state.history.loading = false;
        state.history.loaded = true;
        state.history.error = toText(msg.message, "Could not load history.");
        scheduleRender();
      }
      if (msg.type.endsWith(".error")) {
        if (!consumedByOp) {
          toast({ tone: "error", title: "Service error", message: toText(msg.message || msg.code || `The service reported ${msg.type}.`), timeout: 7000 });
        }
      }
      break;
    }
  }
}

function settlePendingOp(msg) {
  const opId = toText(msg.opId);
  if (!opId) return false;
  const op = state.pendingOps.get(opId);
  if (!op) return false;
  const isError = msg.type === "fs.error" || msg.type.endsWith(".error") || (msg.type === "fs.result" && msg.ok === false) || (msg.type === "project.result" && msg.ok === false);
  if (isError) {
    finishOp(opId, op, new Error(toText(msg.message || msg.code, "The service rejected the operation.")), msg);
    return true;
  }
  if (op.successTypes.includes("*") || op.successTypes.includes(msg.type)) {
    finishOp(opId, op, null, msg);
    return true;
  }
  return false;
}

function finishOp(opId, op, error, msg) {
  clearTimeout(op.timer);
  state.pendingOps.delete(opId);
  if (error) {
    if (!op.quiet) op.reject(error);
    else op.resolve?.(null);
  } else {
    op.resolve?.(msg);
  }
}

function requestOp(type, payload = {}, { successTypes = [], timeout = 15000, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!socket || !socket.connected) {
      reject(new Error("The control channel is not connected."));
      return;
    }
    const opId = uid("op");
    const timer = window.setTimeout(() => {
      state.pendingOps.delete(opId);
      reject(new Error("Timed out waiting for the service."));
    }, timeout);
    state.pendingOps.set(opId, { resolve, reject, successTypes, timer, quiet });
    const ok = socket.send(type, { ...payload, opId });
    if (!ok) {
      clearTimeout(timer);
      state.pendingOps.delete(opId);
      reject(new Error("The message could not be sent."));
    }
  });
}

function fireOp(type, payload = {}) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "The control channel is offline." });
    return false;
  }
  return socket.send(type, { ...payload, opId: uid("op") });
}

function ensureRun(requestId) {
  let run = state.runs.get(requestId);
  if (!run) {
    const outgoing = state.outgoingExec.get(requestId) || {};
    run = {
      requestId,
      command: toText(outgoing.command),
      runtime: toText(outgoing.runtime, state.defaultRuntime || "powershell"),
      cwd: toText(outgoing.cwd),
      status: "running",
      code: null,
      signal: null,
      timedOut: false,
      cancelled: false,
      truncated: false,
      durationMs: null,
      pid: null,
      startedAt: null,
      endedAt: null,
      createdAt: Date.now(),
      approvalId: "",
      message: "",
      output: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      seq: 0,
      cancelRequested: false,
      uiTruncated: false,
    };
    state.runs.set(requestId, run);
  }
  const outgoing = state.outgoingExec.get(requestId);
  if (outgoing) {
    if (!run.command && outgoing.command) run.command = outgoing.command;
    if (!run.runtime && outgoing.runtime) run.runtime = outgoing.runtime;
    if (!run.cwd && outgoing.cwd) run.cwd = outgoing.cwd;
  }
  return run;
}

function appendRunOutput(requestId, data, stream, seq) {
  if (!data) return;
  const run = ensureRun(requestId);
  if (run.status === "pending" || run.status === "approved") run.status = "running";
  if (!run.startedAt) run.startedAt = Date.now();
  run.seq = seq || run.seq;
  if (stream === "stderr") run.stderrBytes = (run.stderrBytes || 0) + data.length;
  else run.stdoutBytes = (run.stdoutBytes || 0) + data.length;

  const MAX_UI_OUTPUT = 4_000_000;
  if (run.output.length + data.length > MAX_UI_OUTPUT) {
    run.uiTruncated = true;
    return;
  }
  run.output += data;

  if (state.view !== "runs") return;
  const cards = document.querySelectorAll(".run-card");
  for (const card of cards) {
    if (card.dataset.requestId !== requestId) continue;
    const pre = card.querySelector("[data-output-for]");
    if (!pre) break;
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 70;
    if (pre.dataset.empty === "1") {
      pre.textContent = "";
      pre.dataset.empty = "0";
      pre.classList.remove("is-empty");
    }
    pre.appendChild(document.createTextNode(data));
    if (state.runsAutoScroll || nearBottom) pre.scrollTop = pre.scrollHeight;
    const stats = card.querySelector(".terminal-stats");
    if (stats) stats.textContent = `${formatBytes(run.stdoutBytes || 0)} out · ${formatBytes(run.stderrBytes || 0)} err`;
    const badge = card.querySelector(".run-badges .badge");
    if (badge && run.status === "running" && !badge.textContent.toLowerCase().includes("running")) {
      scheduleRender();
    }
    break;
  }
}

function applyRootsResult(msg) {
  const roots = asArray(msg.roots).map((root) => {
    if (typeof root === "string") return { path: root, kind: "allowed", name: basename(root) };
    if (!isObject(root) || typeof root.path !== "string") return null;
    return { path: root.path, kind: toText(root.kind, "allowed"), name: toText(root.name, basename(root.path)) };
  }).filter(Boolean);
  const projects = asArray(msg.projects).map((project) => {
    if (!isObject(project) || typeof project.path !== "string") return null;
    return { path: project.path, kind: "project", name: toText(project.name, basename(project.path)) };
  }).filter(Boolean);

  const allowedRoots = roots.filter((root) => root.kind !== "project");
  const projectRoots = roots.filter((root) => root.kind === "project");
  state.files.roots = allowedRoots;
  state.files.projects = projects.length ? projects : projectRoots;
  state.files.updatedAt = Date.now();
  state.config.allowedRoots = allowedRoots.map((root) => root.path);

  if (!state.files.path && roots.length) {
    state.files.path = roots[0].path;
    if (state.view === "files") loadFiles(state.files.path, { quiet: true });
  }
  scheduleRender();
}

function applyProjectList(msg) {
  state.files.projects = asArray(msg.projects).map((project) => {
    if (!isObject(project) || typeof project.path !== "string") return null;
    return { path: project.path, kind: "project", name: toText(project.name, basename(project.path)) };
  }).filter(Boolean);
  scheduleRender();
}

/* ---------- Rendering ---------- */

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  renderFrame = window.requestAnimationFrame(() => {
    renderQueued = false;
    renderNow();
  });
}

function renderNow() {
  renderChrome();
  const app = $("#app-frame");
  if (!app || app.hasAttribute("hidden")) return;
  const root = $("#view-root");
  if (!root) return;
  const builder = VIEW_BUILDERS[state.view] || VIEW_BUILDERS.overview;
  const scrollTop = root.scrollTop;
  const active = document.activeElement;
  const focusKey = active && root.contains(active) ? active.dataset?.focusKey : null;
  const selectionStart = focusKey && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const focusScroll = focusKey && active ? active.getBoundingClientRect().top : null;
  let view;
  try {
    view = builder(ctx);
  } catch (error) {
    console.error("Could not render view", error);
    view = h("div", { class: "view-stack" },
      h("div", { class: "error-state", role: "alert" },
        icon("alert", { size: 16 }),
        h("div", null,
          h("strong", { text: "This view could not be rendered" }),
          h("div", { text: error?.message || "Unexpected UI error." }),
          h("button", { type: "button", class: "btn btn-sm", onClick: () => renderNow() }, "Retry"),
        ),
      ),
    );
  }
  root.replaceChildren(view);
  root.scrollTop = scrollTop;
  if (focusKey) {
    const next = root.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
    if (next) {
      try {
        next.focus({ preventScroll: true });
        if (selectionStart !== null && typeof next.setSelectionRange === "function") {
          next.setSelectionRange(selectionStart, selectionStart);
        }
        if (focusScroll !== null) {
          const delta = next.getBoundingClientRect().top - focusScroll;
          if (Math.abs(delta) > 1) root.scrollTop += delta;
        }
      } catch { /* ignore */ }
    }
  }
  const meta = VIEW_META[state.view] || VIEW_META.overview;
  document.title = `${meta.title}${state.approvals.size ? ` (${state.approvals.size})` : ""} · Arbiter`;
  updateTimers();
}

function renderChrome() {
  const meta = VIEW_META[state.view] || VIEW_META.overview;
  const title = document.getElementById("section-title");
  const eyebrow = document.getElementById("section-eyebrow");
  if (title) title.textContent = meta.title;
  if (eyebrow) eyebrow.textContent = meta.eyebrow;

  for (const button of document.querySelectorAll("[data-nav]")) {
    const section = button.dataset.nav;
    if (section === state.view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
    const badgeEl = button.querySelector("[data-badge]");
    if (!badgeEl) continue;
    if (section === "approvals") {
      const count = state.approvals.size;
      badgeEl.hidden = count === 0;
      badgeEl.textContent = count > 99 ? "99+" : String(count);
      button.setAttribute("aria-label", count ? `Approvals, ${count} pending` : "Approvals");
    } else if (section === "runs") {
      const count = Array.from(state.runs.values()).filter((run) => run.status === "running").length;
      badgeEl.hidden = count === 0;
      badgeEl.textContent = String(count);
      badgeEl.dataset.tone = "cyan";
      button.setAttribute("aria-label", count ? `Runs, ${count} running` : "Runs");
    } else if (section === "terminals") {
      const count = Array.from(state.terminals.values()).filter((session) => !session.finished && session.status !== "exited" && session.status !== "pending").length;
      badgeEl.hidden = count === 0;
      badgeEl.textContent = String(count);
      badgeEl.dataset.tone = "cyan";
      button.setAttribute("aria-label", count ? `Terminals, ${count} live` : "Terminals");
    }
  }

  const version = state.server?.version || state.boot?.version || APP_VERSION;
  const protocol = state.protocol ?? state.boot?.protocol ?? 1;
  const versionText = document.getElementById("version-text");
  const protocolText = document.getElementById("protocol-text");
  if (versionText) versionText.textContent = `v${version}`;
  if (protocolText) protocolText.textContent = `Protocol ${protocol}`;

  updateConnectionChrome();

  const hostText = document.getElementById("host-text");
  const hostChip = document.getElementById("host-chip");
  if (hostText) {
    const hostname = state.server?.hostname;
    const platform = state.server?.platform || state.boot?.platform || "win32";
    hostText.textContent = hostname ? `${hostname} · ${platform}` : `127.0.0.1:${state.boot?.port || DEFAULT_PORT} · ${platform}`;
  }
  if (hostChip) {
    hostChip.dataset.state = state.connection === "connected" ? "connected" : state.connection === "reconnecting" || state.connection === "connecting" || state.connection === "authenticating" ? "reconnecting" : "offline";
    hostChip.title = state.server ? `Arbiter ${state.server.version || ""} on ${state.server.hostname || "localhost"}` : "Local Arbiter service";
  }

  const emergencyBtn = document.getElementById("emergency-btn");
  const emergencyLabel = emergencyBtn?.querySelector(".emergency-label");
  const resetBtn = document.getElementById("reset-btn");
  if (emergencyBtn) {
    emergencyBtn.dataset.engaged = state.emergency.engaged ? "true" : "false";
    emergencyBtn.disabled = state.emergency.engaged || state.connection !== "connected";
    if (emergencyLabel) emergencyLabel.textContent = state.emergency.engaged ? "Emergency active" : "Emergency stop";
    emergencyBtn.title = state.emergency.engaged ? "Emergency stop is engaged. Use Reset." : "Kill every process tree immediately (Ctrl+Shift+E)";
  }
  if (resetBtn) {
    resetBtn.hidden = !state.emergency.engaged;
    resetBtn.disabled = state.connection !== "connected" && !state.emergency.pending;
  }

  const banner = document.getElementById("emergency-banner");
  const bannerText = document.getElementById("emergency-text");
  if (banner) banner.hidden = !state.emergency.engaged;
  if (bannerText) {
    if (state.emergency.pending) bannerText.textContent = "Sending the stop signal to the service…";
    else {
      const since = state.emergency.since ? ` Since ${formatTime(state.emergency.since)}.` : "";
      const reason = state.emergency.reason ? ` ${state.emergency.reason}` : " All processes are being terminated and new work is blocked.";
      bannerText.textContent = `${since}${reason}`.trim();
    }
  }
  document.body.dataset.emergency = state.emergency.engaged ? "true" : "false";

  const linkBanner = document.getElementById("link-banner");
  const linkText = document.getElementById("link-banner-text");
  if (linkBanner) {
    const show = state.everConnected && state.connection !== "connected" && state.connection !== "fatal";
    linkBanner.hidden = !show;
    if (show && linkText) {
      if (state.connection === "reconnecting") {
        linkText.textContent = `Connection lost. Reconnecting${state.reconnect.attempt ? ` (attempt ${state.reconnect.attempt})` : ""}${state.reconnect.delay ? ` in ${(state.reconnect.delay / 1000).toFixed(1)}s` : ""}…`;
      } else if (state.connection === "offline") {
        linkText.textContent = "Control channel offline. Retrying automatically…";
      } else {
        linkText.textContent = "Connecting to the Arbiter service…";
      }
    }
  }
  document.title = `${meta.title}${state.approvals.size ? ` (${state.approvals.size})` : ""} · Arbiter`;
}

function setTextIfChanged(element, value) {
  if (element && element.textContent !== value) element.textContent = value;
}

function updateConnectionChrome() {
  const pill = document.getElementById("conn-pill");
  const text = document.getElementById("conn-text");
  const latency = document.getElementById("conn-latency");
  if (!pill || !text) return;
  let label = "Starting";
  let tone = "connecting";
  if (state.connection === "connected") { label = "Connected"; tone = "connected"; }
  else if (state.connection === "reconnecting") { label = "Reconnecting"; tone = "reconnecting"; }
  else if (state.connection === "connecting") { label = "Connecting"; tone = "connecting"; }
  else if (state.connection === "authenticating") { label = "Authenticating"; tone = "connecting"; }
  else if (state.connection === "offline") { label = "Offline"; tone = "offline"; }
  else if (state.connection === "fatal") { label = "Pairing required"; tone = "fatal"; }
  pill.dataset.state = tone;
  setTextIfChanged(text, label);
  if (latency) setTextIfChanged(latency, state.connection === "connected" && state.latency !== null ? `${state.latency} ms` : "");
}

/* ---------- Timers / announcements ---------- */

function startClock() {
  clearInterval(clockTimer);
  clockTimer = window.setInterval(updateTimers, 1000);
}

function updateTimers() {
  const now = Date.now();
  for (const el of document.querySelectorAll("[data-elapsed]")) {
    const start = toNumber(el.dataset.start);
    if (start === null) continue;
    const end = toNumber(el.dataset.end);
    el.textContent = formatDuration((end || now) - start);
  }
  for (const el of document.querySelectorAll("[data-countdown]")) {
    const expires = toNumber(el.dataset.expires);
    if (expires === null) continue;
    const remaining = expires - now;
    if (remaining <= 0) {
      el.textContent = "Expired";
      el.classList.add("is-expired");
      const card = el.closest(".approval-card");
      if (card) {
        card.classList.add("is-expired");
        for (const button of card.querySelectorAll(".approval-actions button")) button.disabled = true;
      }
    } else {
      el.textContent = `Expires in ${formatCountdown(remaining)}`;
      el.classList.toggle("is-urgent", remaining < 30000);
    }
  }
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(total / 60);
  const sec = total % 60;
  if (min >= 60) return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function sendSafe(type, payload = {}) {
  if (!socket || !socket.connected) return false;
  return socket.send(type, payload);
}

/* ---------- Navigation ---------- */

function navigate(section) {
  if (!VIEW_META[section]) return;
  state.view = section;
  try { history.replaceState(null, "", `#${section}`); } catch { /* ignore */ }
  const root = $("#view-root");
  if (root) root.scrollTop = 0;

  if (section === "approvals" && state.everConnected) sendSafe("approvals.list");
  if (section === "runs" && state.everConnected) sendSafe("runs.list");
  if (section === "terminals" && state.everConnected) refreshTerminals();
  if (section === "history") {
    if (!state.history.loaded || Date.now() - (state.history.updatedAt || 0) > 20000) refreshHistory();
  }
  if (section === "files") {
    if (!state.files.roots.length) {
      sendSafe("fs.roots");
      sendSafe("project.list");
    }
    if (state.files.path) loadFiles(state.files.path, { quiet: true });
  }
  if (section === "settings") {
    sendSafe("config.get");
    sendSafe("startup.get");
    if (!state.extension.checked && !state.extension.checking) probeExtension();
  }

  renderNow();
  const title = document.getElementById("section-title");
  if (title) {
    try { title.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

/* ---------- Approvals / runs ---------- */

function approve(approvalId, decision, scope) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Approvals need an active control channel." });
    return;
  }
  if (decision === "approve" && state.emergency.engaged) {
    toast({ tone: "error", title: "Emergency stop is engaged", message: "Reset the emergency stop before approving new work." });
    return;
  }
  const approval = state.approvals.get(approvalId);
  if (!approval) return;
  const sent = socket.send("approval.decision", { approvalId, decision, scope, note: "" });
  if (!sent) {
    toast({ tone: "error", title: "Could not send decision", message: "The control channel is offline." });
    return;
  }
  approval.pendingDecision = decision;
  scheduleRender();
  toast({
    tone: decision === "deny" ? "warning" : "info",
    title: decision === "deny" ? "Denial sent" : "Approval sent",
    message: decision === "deny" ? "The request will be rejected." : `Scope: ${scope}. Waiting for the service to confirm.`,
    timeout: 3500,
  });
  window.setTimeout(() => {
    if (state.approvals.get(approvalId)?.pendingDecision === decision) {
      approval.pendingDecision = null;
      scheduleRender();
    }
  }, 12000);
}

function cancelRun(requestId) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Cancel needs an active control channel." });
    return;
  }
  const run = state.runs.get(requestId);
  if (!run || run.status !== "running") return;
  const sent = socket.send("exec.cancel", { requestId });
  if (sent) {
    run.cancelRequested = true;
    toast({ tone: "info", title: "Cancel requested", message: "The service is terminating the process tree.", timeout: 4000 });
    scheduleRender();
  } else {
    toast({ tone: "error", title: "Could not cancel", message: "The control channel is offline." });
  }
}

function runTest() {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Start the Arbiter service and reconnect first." });
    return;
  }
  if (!state.config.allowedRoots.length && !state.config.projects.length) {
    toast({ tone: "warning", title: "Choose a project folder first", message: "Add an allowed folder in Settings before running commands." });
    navigate("settings");
    return;
  }
  if (state.emergency.engaged) {
    toast({ tone: "error", title: "Execution blocked", message: "Reset the emergency stop before running a command." });
    return;
  }
  const requestId = uid("run");
  const cwd = state.config.allowedRoots[0] || state.files.roots[0]?.path || undefined;
  const request = {
    command: "Get-ChildItem | Select-Object -First 12",
    runtime: "powershell",
    cwd,
    reason: "Verify local command execution from the Arbiter control panel",
    source: { site: "control-panel" },
    timeoutMs: state.config.defaultTimeoutMs || 120000,
  };
  state.outgoingExec.set(requestId, request);
  const run = ensureRun(requestId);
  run.command = request.command;
  run.runtime = request.runtime;
  run.cwd = toText(cwd);
  run.status = "pending";
  run.createdAt = Date.now();
  const sent = socket.send("exec.request", { requestId, ...request });
  if (!sent) {
    state.runs.delete(requestId);
    state.outgoingExec.delete(requestId);
    toast({ tone: "error", title: "Could not send test command", message: "The control channel closed before the request was sent." });
    scheduleRender();
    return;
  }
  toast({ tone: "info", title: "Test command submitted", message: "If approval is required, decide it in Approvals or below.", timeout: 5000 });
  navigate("runs");
}

/* ---------- Files / projects ---------- */

async function loadFiles(path, { quiet = false } = {}) {
  const target = toText(path).trim();
  if (!target) return;
  if (!socket || !socket.connected) {
    state.files.error = "The control channel is offline.";
    state.files.loading = false;
    scheduleRender();
    return;
  }
  const seq = ++state.files.seq;
  state.files.path = target;
  state.files.loading = true;
  state.files.error = null;
  if (!quiet) scheduleRender();
  else scheduleRender();
  try {
    const result = await requestOp("fs.list", { path: target }, { successTypes: ["fs.list.result"], timeout: 15000 });
    if (seq !== state.files.seq) return;
    state.files.path = toText(result.path, target);
    state.files.entries = asArray(result.entries).filter(isObject);
    state.files.loading = false;
    state.files.error = null;
    state.files.updatedAt = Date.now();
    scheduleRender();
  } catch (error) {
    if (seq !== state.files.seq) return;
    state.files.loading = false;
    state.files.error = error?.message || "Could not list this folder.";
    scheduleRender();
  }
}

function refreshFiles() {
  if (state.files.path) loadFiles(state.files.path);
  else {
    sendSafe("fs.roots");
    sendSafe("project.list");
  }
}

function reveal(path) {
  if (!path) return;
  if (!fireOp("fs.reveal", { path })) return;
  toast({ tone: "info", title: "Reveal requested", message: "Explorer should open with this path selected.", timeout: 3500 });
}

function openPreview(entry) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "File previews need an active control channel." });
    return;
  }
  const path = toText(entry.path);
  if (!path) return;
  const modal = openModal({
    title: toText(entry.name, basename(path)),
    subtitle: path,
    size: "wide",
    iconName: "fileText",
    iconTone: "lime",
    content: h("div", { class: "modal-loading" }, h("span", { class: "spinner" }), "Reading file preview…"),
    footer: h("button", { type: "button", class: "btn", onClick: () => closeModal() }, "Close"),
  });

  requestOp("fs.read", { path, maxBytes: PREVIEW_LIMIT }, { successTypes: ["fs.read.result"], timeout: 20000 })
    .then((result) => {
      if (!modal || modal.closed) return;
      const content = toText(result.content);
      const truncated = Boolean(result.truncated);
      const binary = content.includes("\u0000");
      modal.body.replaceChildren(
        h("div", { class: "preview-meta" },
          h("span", { class: "chip chip-cyan", text: `${formatBytes(result.size)}` }),
          h("span", { class: "chip", text: toText(result.encoding, "utf8") }),
          truncated ? h("span", { class: "badge badge-amber", text: "Truncated" }) : null,
          h("span", { class: "preview-path", text: toText(result.path, path) }),
        ),
        h("div", { class: "preview-body" }, h("pre", { text: content || "(empty file)" })),
        truncated ? h("div", { class: "preview-note is-warn" }, icon("warning", { size: 13 }), `Preview limited to the first ${formatBytes(PREVIEW_LIMIT)}.`) : null,
        binary ? h("div", { class: "preview-note is-warn" }, icon("warning", { size: 13 }), "This looks like a binary file. The preview may not be meaningful.") : null,
        h("div", { class: "settings-actions", style: { marginTop: "13px" } },
          h("button", { type: "button", class: "btn btn-sm", disabled: !content, onClick: () => copyText(content, { label: "File content copied" }) }, icon("copy", { size: 12 }), "Copy content"),
          h("button", { type: "button", class: "btn btn-sm", onClick: () => reveal(toText(result.path, path)) }, icon("external", { size: 12 }), "Reveal in Explorer"),
          h("button", { type: "button", class: "btn btn-sm", onClick: () => closeModal() }, "Close"),
        ),
      );
    })
    .catch((error) => {
      if (!modal || modal.closed) return;
      modal.body.replaceChildren(
        h("div", { class: "error-state", role: "alert" },
          icon("alert", { size: 16 }),
          h("div", null,
            h("strong", { text: "Preview failed" }),
            h("div", { text: error?.message || "The service could not read this file." }),
            h("button", { type: "button", class: "btn btn-sm", onClick: () => { closeModal(); openPreview(entry); } }, "Retry"),
          ),
        ),
        h("div", { class: "preview-note" }, icon("info", { size: 13 }), "Previews are read-only and limited to 256 KB."),
      );
    });
}

function newFolder() {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Creating folders needs an active control channel." });
    return;
  }
  if (!state.files.path) {
    toast({ tone: "warning", title: "Choose a folder first", message: "Open an allowed root, then create a folder inside it." });
    return;
  }
  const parent = state.files.path;
  const input = h("input", { class: "input input-mono", name: "folder", placeholder: "New folder name", autocomplete: "off", spellcheck: "false", "aria-label": "Folder name", "data-autofocus": "" });
  const errorLine = h("div", { class: "form-error", hidden: true });
  const form = h("form", { class: "form-stack" },
    h("div", { class: "field" },
      h("label", { class: "field-label", text: "Folder name" }),
      input,
      h("span", { class: "field-hint", text: `Created inside ${parent}` }),
    ),
    errorLine,
    h("div", { class: "settings-actions" },
      h("button", { type: "submit", class: "btn btn-primary btn-sm" }, icon("plus", { size: 13 }), "Request new folder"),
      h("span", { class: "field-hint", text: "The service will emit an approval request." }),
    ),
  );
  const modal = openModal({
    title: "New folder",
    subtitle: parent,
    iconName: "folderOpen",
    iconTone: "lime",
    size: "narrow",
    content: form,
    footer: h("button", { type: "button", class: "btn", onClick: () => closeModal() }, "Cancel"),
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = input.value.trim();
    errorLine.hidden = true;
    const problem = validateFolderName(name);
    if (problem) {
      errorLine.replaceChildren(icon("alert", { size: 13 }), problem);
      errorLine.hidden = false;
      input.focus();
      return;
    }
    const path = joinPath(parent, name, servicePlatform());
    if (!modal || modal.closed) return;
    modal.body.replaceChildren(waitingPanel("Waiting for approval…", "The service must approve fs.mkdir before the folder is created. This dialog updates automatically."));
    try {
      const result = await requestOp("fs.mkdir", { path }, { successTypes: ["fs.result"], timeout: 10 * 60 * 1000 });
      if (modal && !modal.closed) closeModal();
      toast({ tone: "success", title: "Folder created", message: toText(result.message, path), timeout: 5000 });
      if (state.files.path) loadFiles(state.files.path, { quiet: true });
    } catch (error) {
      if (!modal || modal.closed) return;
      modal.body.replaceChildren(
        h("div", { class: "error-state", role: "alert" },
          icon("alert", { size: 16 }),
          h("div", null,
            h("strong", { text: "Folder was not created" }),
            h("div", { text: error?.message || "The operation was denied or failed." }),
            h("div", { class: "settings-actions", style: { marginTop: "10px" } },
              h("button", { type: "button", class: "btn btn-sm", onClick: () => { closeModal(); newFolder(); } }, "Try again"),
              h("button", { type: "button", class: "btn btn-sm", onClick: () => { closeModal(); navigate("approvals"); } }, icon("shield", { size: 12 }), "Open approvals"),
            ),
          ),
        ),
      );
    }
  });
}

function validateFolderName(name) {
  if (!name) return "Enter a folder name.";
  if (name === "." || name === "..") return "That name is reserved.";
  if (servicePlatform() === "win32") {
    if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return 'Windows folder names cannot contain < > : " / \\ | ? * or control characters.';
    if (/[. ]$/.test(name)) return "Windows folder names cannot end with a period or space.";
  } else if (/[\/\u0000-\u001f]/.test(name)) {
    return "Folder names cannot contain / or control characters.";
  }
  if (name.length > 255) return "The folder name is too long.";
  return "";
}

function addProject() {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Adding projects needs an active control channel." });
    return;
  }
  const windows = servicePlatform() === "win32";
  const pathInput = h("input", { class: "input input-mono", name: "path", placeholder: windows ? "C:\\Users\\you\\project" : "/home/you/project", "data-autofocus": "", autocomplete: "off", spellcheck: "false", "aria-label": "Project path" });
  const nameInput = h("input", { class: "input", name: "name", placeholder: "Optional friendly name", "aria-label": "Friendly name" });
  const errorLine = h("div", { class: "form-error", hidden: true });
  const form = h("form", { class: "form-stack" },
    h("div", { class: "field" }, h("label", { class: "field-label", text: "Project path" }), pathInput, h("span", { class: "field-hint", text: "An absolute path. Projects become additional allowed roots." })),
    h("div", { class: "field" }, h("label", { class: "field-label", text: "Friendly name" }), nameInput),
    errorLine,
    h("div", { class: "settings-actions" },
      h("button", { type: "submit", class: "btn btn-primary btn-sm" }, icon("plus", { size: 13 }), "Add project"),
    ),
  );
  const modal = openModal({
    title: "Add project",
    subtitle: "Register a named folder the AI may work inside.",
    iconName: "folderOpen",
    iconTone: "lime",
    size: "narrow",
    content: form,
    footer: h("button", { type: "button", class: "btn", onClick: () => closeModal() }, "Cancel"),
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const path = pathInput.value.trim();
    const name = nameInput.value.trim();
    errorLine.hidden = true;
    if (!path) {
      errorLine.replaceChildren(icon("alert", { size: 13 }), "Enter a project path.");
      errorLine.hidden = false;
      return;
    }
    if (!isAbsoluteServicePath(path)) {
      errorLine.replaceChildren(icon("alert", { size: 13 }), windows
        ? "Use an absolute Windows path, for example C:\\Users\\you\\project."
        : "Use an absolute path, for example /home/you/project.");
      errorLine.hidden = false;
      return;
    }
    if (!modal || modal.closed) return;
    modal.body.replaceChildren(waitingPanel("Adding project…", "If the service requires approval, the project will appear after you approve it. This dialog updates automatically."));
    try {
      await requestOp("project.add", { path, name: name || basename(path) }, { successTypes: ["*"], timeout: 10 * 60 * 1000 });
      if (modal && !modal.closed) closeModal();
      toast({ tone: "success", title: "Project added", message: name || path, timeout: 4500 });
      sendSafe("project.list");
      sendSafe("fs.roots");
    } catch (error) {
      if (!modal || modal.closed) return;
      modal.body.replaceChildren(
        h("div", { class: "error-state", role: "alert" },
          icon("alert", { size: 16 }),
          h("div", null,
            h("strong", { text: "Project was not added" }),
            h("div", { text: error?.message || "The operation was denied or failed." }),
            h("button", { type: "button", class: "btn btn-sm", style: { marginTop: "10px" }, onClick: () => { closeModal(); addProject(); } }, "Try again"),
          ),
        ),
      );
    }
  });
}

async function removeProject(project) {
  const name = toText(project.name, basename(project.path));
  const ok = await confirmDialog({
    title: `Remove project “${name}”?`,
    message: "This revokes the project root from Arbiter. It does not delete or modify any files on disk.",
    detail: toText(project.path),
    confirmLabel: "Remove project",
    danger: true,
    iconName: "trash",
  });
  if (!ok) return;
  try {
    await requestOp("project.remove", { path: project.path }, { successTypes: ["*"], timeout: 10 * 60 * 1000 });
    toast({ tone: "success", title: "Project removed", message: name, timeout: 4000 });
    sendSafe("project.list");
    sendSafe("fs.roots");
    if (state.files.path && normalizePathKey(state.files.path, servicePlatform()) === normalizePathKey(project.path, servicePlatform())) {
      state.files.path = state.files.roots[0]?.path || null;
      state.files.entries = [];
    }
    scheduleRender();
  } catch (error) {
    toast({ tone: "error", title: "Could not remove project", message: error?.message || "The operation was denied or failed.", timeout: 7000 });
  }
}

function waitingPanel(title, message) {
  return h("div", { class: "modal-loading", style: { flexDirection: "column", textAlign: "center", gap: "12px", minHeight: "170px" } },
    h("span", { class: "spinner spinner-lg" }),
    h("strong", { text: toText(title), style: { color: "var(--text)" } }),
    h("p", { class: "field-hint", text: toText(message), style: { maxWidth: "330px" } }),
    h("button", { type: "button", class: "btn btn-sm btn-lime-ghost", onClick: () => { closeModal(); navigate("approvals"); } }, icon("shield", { size: 12 }), "Review approvals"),
  );
}

/* ---------- Config / settings ---------- */

function setConfig(patch, { message = "Settings updated" } = {}) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Settings cannot be changed while the control channel is offline." });
    return;
  }
  const previous = normalizeConfig(state.config);
  state.config = normalizeConfig({ ...state.config, ...patch });
  state.configPending = true;
  state.configNotice = message;
  clearTimeout(state.configTimer);
  state.configTimer = window.setTimeout(() => {
    if (!state.configPending) return;
    state.configPending = false;
    state.configNotice = "";
    toast({ tone: "warning", title: "Settings not confirmed", message: "The service did not reply in time. Reloading the current configuration.", timeout: 6000 });
    sendSafe("config.get");
    scheduleRender();
  }, 12000);

  const sent = socket.send("config.set", { patch });
  if (!sent) {
    state.config = previous;
    state.configPending = false;
    state.configNotice = "";
    clearTimeout(state.configTimer);
    toast({ tone: "error", title: "Settings not sent", message: "The control channel closed." });
  }
  scheduleRender();
}

function saveTimeout(value) {
  const raw = toText(value).trim();
  if (!raw) {
    toast({ tone: "warning", title: "Enter a timeout", message: "The timeout must be between 1 second and 30 minutes." });
    return;
  }
  const ms = Math.trunc(Number(raw));
  if (!Number.isFinite(ms) || ms < 1000 || ms > 1800000) {
    toast({ tone: "warning", title: "Invalid timeout", message: "Use a value between 1000 and 1800000 milliseconds." });
    return;
  }
  setConfig({ defaultTimeoutMs: ms }, { message: `Default timeout set to ${formatDuration(ms)}` });
}

function saveConcurrency(value) {
  const count = Math.trunc(Number(toText(value).trim()));
  if (!Number.isFinite(count) || count < 1 || count > 16) {
    toast({ tone: "warning", title: "Invalid concurrency", message: "Use a whole number between 1 and 16." });
    return;
  }
  setConfig({ maxConcurrent: count }, { message: `Maximum concurrency set to ${count}` });
}

function addRoot(path) {
  const value = toText(path).trim();
  if (!value) {
    toast({ tone: "warning", title: "Enter a folder path", message: servicePlatform() === "win32" ? "Use an absolute Windows path, for example C:\\Users\\you\\projects." : "Use an absolute path, for example /home/you/projects." });
    return;
  }
  if (!isAbsoluteServicePath(value)) {
    toast({ tone: "warning", title: "Absolute path required", message: servicePlatform() === "win32" ? "Allowed roots must be absolute Windows paths." : "Allowed roots must be absolute paths, starting with /." });
    return;
  }
  if (state.config.allowedRoots.some((root) => normalizePathKey(root, servicePlatform()) === normalizePathKey(value, servicePlatform()))) {
    toast({ tone: "info", title: "Root already allowed", message: value, timeout: 3000 });
    return;
  }
  const next = [...state.config.allowedRoots, value];
  setConfig({ allowedRoots: next }, { message: "Allowed root added" });
  window.setTimeout(() => sendSafe("fs.roots"), 700);
}

function addRule(effect, pattern) {
  const value = toText(pattern).replace(/\s+/g, " ").trim();
  if (effect !== "allow" && effect !== "deny") return;
  if (!value) {
    toast({ tone: "warning", title: "Enter a command pattern", message: "For example git status, or git push* to match anything starting with git push." });
    return;
  }
  if (value.length > 300) {
    toast({ tone: "warning", title: "Pattern too long", message: "Use at most 300 characters." });
    return;
  }
  if (state.config.commandRules.some((rule) => rule.effect === effect && rule.pattern === value)) {
    toast({ tone: "info", title: "Rule already exists", message: value, timeout: 3000 });
    return;
  }
  setConfig({ commandRules: [...state.config.commandRules, { effect, pattern: value }] }, { message: effect === "deny" ? "Deny rule added" : "Allow rule added" });
}

function removeRule(rule) {
  const next = state.config.commandRules.filter((item) => !(item.effect === rule.effect && item.pattern === rule.pattern));
  setConfig({ commandRules: next }, { message: "Rule removed" });
}

function addProtectedPath(path) {
  const value = toText(path).trim();
  if (!value) {
    toast({ tone: "warning", title: "Enter a path", message: "For example ~/.ssh or /etc/secrets. Everything inside it is protected too." });
    return;
  }
  if (state.config.protectedPaths.includes(value)) {
    toast({ tone: "info", title: "Already protected", message: value, timeout: 3000 });
    return;
  }
  setConfig({ protectedPaths: [...state.config.protectedPaths, value] }, { message: "Protected path added" });
}

function removeProtectedPath(path) {
  setConfig({ protectedPaths: state.config.protectedPaths.filter((item) => item !== path) }, { message: "Protected path removed" });
}

async function removeRoot(path) {
  const value = toText(path);
  const isLast = state.config.allowedRoots.length <= 1;
  const ok = await confirmDialog({
    title: "Remove allowed root?",
    message: isLast
      ? "This is the last allowed root. The service will not be able to browse files until another root is added. No files are deleted."
      : "The service will lose access to this folder. No files are deleted. Existing projects outside this root remain available.",
    detail: value,
    confirmLabel: "Remove root",
    danger: true,
    iconName: "trash",
  });
  if (!ok) return;
  const next = state.config.allowedRoots.filter((root) => normalizePathKey(root, servicePlatform()) !== normalizePathKey(value, servicePlatform()));
  setConfig({ allowedRoots: next }, { message: "Allowed root removed" });
  window.setTimeout(() => sendSafe("fs.roots"), 700);
}

function setStartup(enabled) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Startup is managed by the service." });
    return;
  }
  state.startup.pending = true;
  state.startup.enabled = Boolean(enabled);
  clearTimeout(startupTimer);
  startupTimer = window.setTimeout(() => {
    if (!state.startup.pending) return;
    state.startup.pending = false;
    toast({ tone: "warning", title: "Startup not confirmed", message: "The service did not reply. Refreshing its startup status.", timeout: 5000 });
    sendSafe("startup.get");
    scheduleRender();
  }, 15000);
  const sent = socket.send("startup.set", { enabled: Boolean(enabled) });
  if (!sent) {
    state.startup.pending = false;
    state.startup.enabled = !enabled;
    toast({ tone: "error", title: "Startup not updated", message: "The control channel closed." });
  }
  scheduleRender();
}

/* ---------- Pairing / MCP ---------- */

function copyToken() {
  const token = state.boot?.token;
  if (!token) {
    toast({ tone: "warning", title: "No token in this session", message: "Reload the panel from the local service to obtain /api/bootstrap again." });
    return;
  }
  copyText(token, { label: "Pairing token copied" });
}

function copyPairingDetails() {
  const token = state.boot?.token;
  const port = state.boot?.port || DEFAULT_PORT;
  if (!token) {
    toast({ tone: "warning", title: "No token in this session", message: "Reload the panel to obtain /api/bootstrap again." });
    return;
  }
  const details = JSON.stringify({ service: "Arbiter", url: `http://127.0.0.1:${port}/`, port, token }, null, 2);
  copyText(details, { label: "Pairing details copied" });
}

function pairExtension() {
  const token = state.boot?.token;
  const port = state.boot?.port || DEFAULT_PORT;
  if (!token) {
    toast({ tone: "error", title: "Pairing token missing", message: "Reload the panel from the local service first." });
    return;
  }
  window.postMessage({ source: "arbiter-control", type: "arbiter:pair", token, port }, location.origin);
  state.pairHint = true;
  if (state.view === "settings") scheduleRender();
  toast({
    tone: "success",
    title: "Pairing signal sent",
    message: "Keep the browser extension installed. If it did not respond, use the manual token steps.",
    timeout: 7000,
  });
}

function getMcpSnippet() {
  return JSON.stringify({
    mcpServers: {
      arbiter: {
        command: "node",
        args: ["<install-dir>\\src\\mcp\\mcp-server.js"],
      },
    },
  }, null, 2);
}

function copyMcpSnippet() {
  copyText(getMcpSnippet(), { label: "MCP configuration copied" });
}

async function probeExtension() {
  if (state.extension.checking) return;
  state.extension.checking = true;
  if (state.view === "settings") scheduleRender();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch("/download/extension.xpi", { method: "HEAD", cache: "no-store", signal: controller.signal });
    state.extension.available = Boolean(response.ok);
  } catch {
    state.extension.available = false;
  } finally {
    clearTimeout(timeout);
    state.extension.checking = false;
    state.extension.checked = true;
    scheduleRender();
  }
}

/* ---------- Refresh ---------- */

function refreshApprovals() {
  if (!sendSafe("approvals.list")) toast({ tone: "error", title: "Not connected", message: "Could not request approvals." });
}

function refreshRuns() {
  if (!sendSafe("runs.list")) toast({ tone: "error", title: "Not connected", message: "Could not request runs." });
}

/* ---------- Terminals ---------- */

async function hydrateTerminalOutput(sessionId) {
  const session = state.terminals.get(sessionId);
  if (!session || session.finished || session.status === "pending") return;
  if ((session.chunks || []).length) return;
  try {
    const result = await requestOp(
      "session.output",
      { sessionId, limit: 300000 },
      { successTypes: ["session.output.result"], timeout: 8000 },
    );
    const target = state.terminals.get(sessionId);
    if (!target || (target.chunks || []).length) return;
    const chunks = [];
    if (result.stdout) chunks.push({ stream: "stdout", data: toText(result.stdout) });
    if (result.stderr) chunks.push({ stream: "stderr", data: toText(result.stderr) });
    target.chunks = chunks;
    target.outputBytes = toNumber(result.outputBytes, target.outputBytes);
    target.truncated = Boolean(result.truncated) || Boolean(target.truncated);
    if (state.view === "terminals") scheduleRender();
  } catch {
    /* backlog is best effort; live output still streams in */
  }
}

async function refreshTerminals() {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "The control channel is offline." });
    return;
  }
  try {
    const result = await requestOp("session.list", {}, { successTypes: ["session.list.result"], timeout: 8000 });
    const live = asArray(result.sessions);
    const seen = new Set();
    for (const entry of live) {
      const sessionId = toText(entry.sessionId);
      if (!sessionId) continue;
      seen.add(sessionId);
      const existing = state.terminals.get(sessionId);
      if (existing) {
        existing.status = toText(entry.status, existing.status);
        existing.outputBytes = toNumber(entry.outputBytes, existing.outputBytes);
        existing.truncated = Boolean(entry.truncated);
        existing.lastActivityAt = toNumber(entry.lastActivityAt, existing.lastActivityAt);
        if (!toNumber(existing.pid) && entry.pid) existing.pid = entry.pid;
      } else {
        state.terminals.set(sessionId, normalizeTerminalSession(entry));
      }
    }
    for (const [sessionId, session] of state.terminals) {
      if (session.finished || session.status === "pending") continue;
      if (!seen.has(sessionId)) {
        session.finished = true;
        session.status = "exited";
      }
    }
    state.terminalError = "";
    // A terminal can outlive the page that started it. Pull the backlog so a
    // reloaded panel does not show a live session with a blank buffer.
    for (const sessionId of seen) {
      const session = state.terminals.get(sessionId);
      if (session && !session.finished && !(session.chunks || []).length) {
        void hydrateTerminalOutput(sessionId);
      }
    }
  } catch (error) {
    state.terminalError = error?.message || "Could not load terminals.";
    toast({ tone: "error", title: "Terminals unavailable", message: state.terminalError, timeout: 7000 });
  }
  scheduleRender();
}

function startTerminal(form) {
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "The control channel is offline." });
    return;
  }
  const requestId = uid("sreq");
  const payload = {
    type: "session.start",
    requestId,
    runtime: toText(form.runtime, "powershell"),
    command: toText(form.command),
    cwd: toText(form.cwd) || undefined,
    title: toText(form.title) || undefined,
    reason: "Started from the Arbiter control panel",
    source: { site: "control-panel" },
  };
  state.terminalError = "";
  state.terminals.set(requestId, {
    sessionId: requestId,
    requestId,
    title: payload.title || "Terminal request",
    command: payload.command,
    runtime: payload.runtime,
    status: "pending",
    startedAt: Date.now(),
    chunks: [],
    finished: false,
  });
  if (!socket.send("session.start", payload)) {
    state.terminals.delete(requestId);
    state.terminalError = "The request could not be sent.";
    toast({ tone: "error", title: "Not connected", message: state.terminalError });
  }
  scheduleRender();
}

function stopTerminal(sessionId) {
  if (!socket || !socket.connected) return;
  const sent = socket.send("session.stop", {
    opId: uid("op"),
    sessionId,
    reason: "Stopped from the control panel",
  });
  if (sent) {
    const session = state.terminals.get(sessionId);
    if (session && !session.finished) session.status = "stopping";
    scheduleRender();
  }
}

function terminalWrite(sessionId, data, options = {}) {
  if (!socket || !socket.connected) return;
  socket.send("session.write", {
    sessionId,
    data: String(data),
    newline: options.raw ? false : true,
    echo: true,
  });
}

function setTerminalDraft(sessionId, value, { quiet = false } = {}) {
  if (value) state.terminalDraft.set(sessionId, value);
  else state.terminalDraft.delete(sessionId);
  if (!quiet) scheduleRender();
}

function setTerminalForm(patch, { quiet = false } = {}) {
  state.terminalForm = { ...state.terminalForm, ...patch };
  if (!quiet) scheduleRender();
}

function dismissTerminal(sessionId) {
  state.terminals.delete(sessionId);
  state.terminalDraft.delete(sessionId);
  scheduleRender();
}

function clearExitedTerminals() {
  for (const [sessionId, session] of state.terminals) {
    if (session.finished || session.status === "exited") state.terminals.delete(sessionId);
  }
  scheduleRender();
}

function refreshHistory() {
  if (!socket || !socket.connected) {
    state.history.loading = false;
    state.history.error = "The control channel is offline.";
    state.history.loaded = true;
    scheduleRender();
    return;
  }
  state.history.loading = true;
  state.history.error = null;
  if (!state.history.loaded) scheduleRender();
  const sent = socket.send("history.list", { limit: 100 });
  if (!sent) {
    state.history.loading = false;
    state.history.error = "Could not request history.";
    state.history.loaded = true;
    scheduleRender();
  }
}

function refreshConfig() {
  if (!sendSafe("config.get")) toast({ tone: "error", title: "Not connected", message: "Could not request configuration." });
}

function refreshStartup() {
  if (!sendSafe("startup.get")) toast({ tone: "error", title: "Not connected", message: "Could not request startup status." });
}

/* ---------- Emergency ---------- */

function engageEmergency() {
  if (state.emergency.engaged) {
    toast({ tone: "info", title: "Emergency stop already engaged", message: "Use Reset after the service has stopped all work.", timeout: 4000 });
    return;
  }
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "The emergency stop cannot be sent while the control channel is offline." });
    return;
  }
  const previous = { ...state.emergency };
  const reason = "User pressed emergency stop in the Arbiter control panel";
  state.emergency = { engaged: true, since: Date.now(), reason, by: "control", pending: true };
  const sent = socket.send("emergency.stop", { engage: true, reason });
  if (!sent) {
    state.emergency = previous;
    toast({ tone: "error", title: "Emergency stop not sent", message: "The control channel closed." });
    scheduleRender();
    return;
  }
  pushActivity({ kind: "emergency", text: "Emergency stop requested", status: "error", tone: "danger" });
  toast({
    tone: "error",
    title: "Emergency stop sent",
    message: "All process trees are being terminated. New work is blocked until you reset.",
    timeout: 9000,
    actions: [{ label: "Reset", onClick: () => resetEmergency() }],
  });
  scheduleRender();
  window.setTimeout(() => {
    if (state.emergency.engaged && state.emergency.pending) {
      state.emergency.pending = false;
      scheduleRender();
    }
  }, 6000);
}

async function resetEmergency() {
  if (!state.emergency.engaged) {
    toast({ tone: "info", title: "Emergency stop is not engaged", timeout: 3000 });
    return;
  }
  if (!socket || !socket.connected) {
    toast({ tone: "error", title: "Not connected", message: "Reconnect before resetting the emergency stop." });
    return;
  }
  const ok = await confirmDialog({
    title: "Reset emergency stop?",
    message: "New approvals and commands will be allowed again. Processes killed by the stop will not be restarted automatically.",
    detail: state.emergency.since ? `Engaged since ${formatTime(state.emergency.since, { date: true })}${state.emergency.reason ? ` · ${state.emergency.reason}` : ""}` : "",
    confirmLabel: "Reset and resume",
    danger: false,
    iconName: "reset",
  });
  if (!ok) return;
  const sent = socket.send("emergency.stop", { engage: false, reason: "User reset emergency stop from the Arbiter control panel" });
  if (!sent) {
    toast({ tone: "error", title: "Reset not sent", message: "The control channel closed." });
    return;
  }
  toast({ tone: "info", title: "Reset requested", message: "Waiting for the service to confirm.", timeout: 4000 });
}

/* ---------- Modals ---------- */

function openShortcutHelp() {
  const row = (keys, description) => h("div", { class: "detail-field" },
    h("span", { class: "detail-label", text: description }),
    h("span", { class: "field-control" }, keys.map((key) => h("kbd", { text: key }))),
  );
  openModal({
    title: "Keyboard shortcuts & safety",
    subtitle: "Operator controls available from anywhere in the panel.",
    iconName: "keyboard",
    iconTone: "lime",
    size: "narrow",
    content: h("div", { class: "settings-stack" },
      h("div", { class: "history-details" },
        row(["Ctrl", "Shift", "E"], "Emergency stop — immediate"),
        row(["?"], "Open this help"),
        row(["Esc"], "Close a dialog"),
        row(["Tab"], "Move focus / trap inside dialogs"),
        row(["Enter"], "Activate focused control"),
      ),
      notice({ tone: "warn", iconName: "shield", title: "Emergency stop is global.", message: "It kills every process tree, rejects queued approvals, and blocks new work until you confirm a reset." }),
      notice({ iconName: "info", title: "Approval safety.", message: "The first decision wins. “For 12h” remembers the exact command or file target for up to 12 hours; restarting Arbiter clears it." }),
    ),
    footer: h("button", { type: "button", class: "btn btn-primary", onClick: () => closeModal() }, "Got it"),
  });
}

function openGuide() {
  const download = state.extension.checking
    ? notice({ iconName: "info", title: "Checking for the Firefox package…", message: "For Chrome or Brave, build and load the unpacked extension from dist\\chromium." })
    : state.extension.available
      ? h("a", { class: "download-link", href: "/download/extension.xpi", download: "" },
        h("span", { class: "quick-icon", "aria-hidden": "true" }, icon("download", { size: 15 })),
        h("span", { class: "quick-copy" },
          h("span", { class: "quick-title", text: "Download extension.xpi" }),
          h("span", { class: "quick-sub", text: "Firefox package · unsigned; release builds require signing" }),
        ),
        h("span", { class: "quick-chevron", "aria-hidden": "true" }, icon("arrowRight", { size: 14 })),
      )
      : notice({
          iconName: "info",
          title: "No Firefox XPI is being served.",
          message: "For Firefox, run npm run build:xpi (unsigned; release Firefox requires signing). For Chrome or Brave, run npm run build:chromium and load dist\\chromium.",
        });

  openModal({
    title: "Set up the browser extension",
    subtitle: "Install once, pair with this service, and switch it on only for chats where you need it.",
    iconName: "download",
    iconTone: "lime",
    content: h("div", { class: "settings-stack" },
      h("ol", { class: "manual-steps", style: { marginTop: "0" } },
        h("li", { text: "Install and pin Arbiter in your browser. The XPI below is an unsigned Firefox package; for Chrome or Brave, load dist\\chromium as an unpacked extension." }),
        h("li", { text: "Click Pair extension below to connect it to this local service. The pairing token stays on this computer." }),
        h("li", { text: "Open the extension popup, switch Arbiter on, then open or reload your AI chat. Turn on Agent mode in the HUD and keep Ask selected." }),
      ),
      download,
      notice({ iconName: "shield", title: "You stay in control.", message: "Ask mode shows each command before it runs. Turn the toolbar switch off when you do not need Arbiter; reload an already-open chat to hide the HUD." }),
    ),
    footer: h("div", { style: { display: "flex", gap: "7px", flexWrap: "wrap" } },
      h("button", { type: "button", class: "btn btn-primary", onClick: () => { pairExtension(); closeModal(); } }, icon("link", { size: 14 }), "Pair extension"),
      h("button", { type: "button", class: "btn", onClick: () => closeModal() }, "Close"),
    ),
  });
}

function showHistoryDetails(entry) {
  const risk = normalizeRisk(entry.risk?.level ? entry.risk : entry.riskLevel);
  const decision = toText(entry.decision, "unknown");
  const when = entry.ts ?? entry.at ?? entry.createdAt;
  const output = typeof entry.output === "string" ? entry.output : typeof entry.stdout === "string" ? entry.stdout : "";
  const source = isObject(entry.source) ? entry.source : {};
  const commandPath = entry.command || entry.path || entry.targetPath || "";
  const field = (label, value, { wide = false, mono = true } = {}) => value === null || value === undefined || value === "" ? null
    : h("div", { class: `detail-field${wide ? " is-wide" : ""}` },
        h("span", { class: "detail-label", text: label }),
        h("span", { class: `detail-value${mono ? "" : " is-sans"}`, text: String(value) }),
      );

  openModal({
    title: entry.title || kindLabel(entry.kind),
    subtitle: when ? formatTime(when, { date: true }) : "Audit entry",
    iconName: entry.kind?.startsWith("file_") ? "folderOpen" : entry.kind === "emergency" ? "stop" : "history",
    iconTone: riskToneForIcon(risk.level),
    size: "wide",
    content: h("div", null,
      h("div", { class: "preview-meta" },
        appBadge(kindLabel(entry.kind), "muted"),
        appBadge(`${riskLabel(risk.level)} risk`, riskToneForIcon(risk.level)),
        appBadge(decision === "approve" || decision === "approved" ? "approved" : decision === "deny" || decision === "denied" ? "denied" : decision || "no decision", decision === "deny" || decision === "denied" ? "danger" : decision ? "lime" : "muted"),
        entry.scope ? appBadge(`scope: ${entry.scope}`, "muted") : null,
      ),
      h("div", { class: "history-details" },
        field("Time", when ? formatTime(when, { date: true }) : "—"),
        field("Kind", kindLabel(entry.kind)),
        field("Command / path", commandPath, { wide: true }),
        field("Working directory", entry.cwd, { wide: true }),
        field("Reason", entry.reason, { wide: true, mono: false }),
        field("Source", source.site ? `${source.site}${source.conversationId ? ` · ${source.conversationId}` : ""}` : "Local / MCP"),
        field("Decision by", entry.by || entry.decidedBy || "—"),
        field("Request ID", entry.requestId || entry.opId || entry.id, { wide: true }),
        field("Exit", entry.code === null || entry.code === undefined ? (entry.signal ? `signal ${entry.signal}` : "—") : `${entry.code}${entry.signal ? ` · signal ${entry.signal}` : ""}`),
        field("Duration", entry.durationMs !== null && entry.durationMs !== undefined ? formatDuration(entry.durationMs) : "—"),
        field("Flags", [entry.timedOut ? "timed out" : "", entry.cancelled ? "cancelled" : "", entry.truncated ? "truncated" : ""].filter(Boolean).join(", ") || "—"),
        risk.reasons.length ? field("Risk reasons", risk.reasons.join(" · "), { wide: true, mono: false }) : null,
      ),
      output
        ? h("div", { class: "detail-block" },
            h("div", { class: "detail-block-head" },
              h("span", { text: "Captured output" }),
              h("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(output, { label: "Output copied" }) }, icon("copy", { size: 11 }), "Copy"),
            ),
            h("pre", { text: output }),
          )
        : null,
    ),
    footer: h("div", { style: { display: "flex", gap: "7px", flexWrap: "wrap" } },
      commandPath ? h("button", { type: "button", class: "btn", onClick: () => copyText(commandPath, { label: "Command or path copied" }) }, icon("copy", { size: 13 }), "Copy command / path") : null,
      h("button", { type: "button", class: "btn btn-primary", onClick: () => closeModal() }, "Close"),
    ),
  });
}

function appBadge(text, tone = "muted") {
  return h("span", { class: `badge${tone && tone !== "muted" ? ` badge-${tone}` : " badge-muted"}`, text: toText(text) });
}

function riskToneForIcon(level) {
  if (level === "critical" || level === "high") return "danger";
  if (level === "medium") return "amber";
  if (level === "low") return "cyan";
  return "";
}

/* ---------- Run output helpers ---------- */

function copyRunOutput(requestId) {
  const run = state.runs.get(requestId);
  if (!run?.output) {
    toast({ tone: "warning", title: "No output to copy", timeout: 3000 });
    return;
  }
  copyText(run.output, { label: "Command output copied" });
}

function clearRunOutput(requestId) {
  const run = state.runs.get(requestId);
  if (!run) return;
  run.output = "";
  run.uiCleared = true;
  scheduleRender();
  toast({ tone: "info", title: "Output cleared from this panel", message: "The run itself was not affected.", timeout: 3200 });
}

function setRunsAutoScroll(value) {
  state.runsAutoScroll = Boolean(value);
  if (state.runsAutoScroll) {
    for (const pre of document.querySelectorAll("[data-output-for]")) pre.scrollTop = pre.scrollHeight;
  }
}

/* ---------- Global events / init ---------- */

function bindStaticEvents() {
  for (const button of document.querySelectorAll("[data-nav]")) {
    button.addEventListener("click", () => navigate(button.dataset.nav));
  }
  document.getElementById("emergency-btn")?.addEventListener("click", () => engageEmergency());
  document.getElementById("reset-btn")?.addEventListener("click", () => resetEmergency());
  document.getElementById("banner-reset-btn")?.addEventListener("click", () => resetEmergency());
  document.getElementById("shortcuts-btn")?.addEventListener("click", () => openShortcutHelp());
  setupRailToggle();
  document.getElementById("link-retry-btn")?.addEventListener("click", () => {
    if (!socket) {
      boot();
      return;
    }
    socket.reconnectNow();
    toast({ tone: "info", title: "Retrying connection", message: "Attempting a fresh control-channel handshake.", timeout: 3000 });
  });

  document.addEventListener("keydown", (event) => {
    if (event.repeat) return;
    if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "e") {
      event.preventDefault();
      engageEmergency();
      return;
    }
    if (event.key === "?" && !isTypingTarget(event.target) && !isModalOpen()) {
      event.preventDefault();
      openShortcutHelp();
    }
  });

  window.addEventListener("online", () => {
    if (state.everConnected && state.connection !== "connected" && socket) {
      socket.reconnectNow();
      toast({ tone: "info", title: "Network is back", message: "Retrying the Arbiter control channel.", timeout: 3500 });
    }
  });

  window.addEventListener("pagehide", () => {
    socket?.close();
  });
}

function init() {
  bindStaticEvents();
  startClock();
  document.title = "Overview · Arbiter";
  boot();
}

init();



/* ---------- Collapsible sidebar ---------- */

function setupRailToggle() {
  const frame = document.getElementById("app-frame");
  const toggle = document.getElementById("rail-toggle");
  if (!frame || !toggle) return;
  const KEY = "arbiter.panel.rail";
  const apply = (collapsed) => {
    frame.dataset.rail = collapsed ? "true" : "false";
    toggle.setAttribute("aria-pressed", String(collapsed));
    const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  };
  let saved = false;
  try { saved = window.localStorage.getItem(KEY) === "1"; } catch { /* storage can be blocked */ }
  apply(saved);
  document.querySelectorAll(".nav-item[aria-label]").forEach((item) => { item.title = item.getAttribute("aria-label"); });
  toggle.addEventListener("click", () => {
    const next = frame.dataset.rail !== "true";
    apply(next);
    try { window.localStorage.setItem(KEY, next ? "1" : "0"); } catch { /* ignore */ }
  });
}
