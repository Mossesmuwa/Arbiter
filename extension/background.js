"use strict";

/*
 * Arbiter — background event page (Firefox MV3, `background.scripts`).
 *
 * Owns the single WebSocket to the local service, keeps service state in memory,
 * relays it to HUD/UI ports, and performs all actions on behalf of the content
 * scripts. Long-lived `arbiter-hud` ports from chat pages plus a 30s alarm keep
 * this event page alive and reconnect it after suspension.
 */

const api = browser;
const EXT_VERSION = api.runtime.getManifest().version;
const HUD_PORT = "arbiter-hud";
const UI_PORT = "arbiter-ui";
const ALLOWED_RUNTIMES = new Set(["powershell", "pwsh", "cmd", "bash", "node", "python", "http"]);
const ACCESS_MODES = new Set(["ask", "read", "full"]);
const RUN_OUTPUT_CAP = 512 * 1024;
const STATE_THROTTLE_MS = 120;
const PING_EVERY_MS = 25000;
const PONG_DEADLINE_MS = 70000;
const OP_TIMEOUT_MS = 30000;
const RESYNC_THROTTLE_MS = 30000;

// The Windows-only stock prompt shipped before the prompt became platform-aware.
// A saved copy of it is treated as "not customized" and upgraded automatically.
const LEGACY_AGENT_PROMPT_V1 = [
  "You are working with Arbiter, a local execution bridge for this conversation.",
  "",
  "When you need a command run on the user's computer, include a fenced code block tagged `arbiter` containing one JSON object:",
  "",
  "```arbiter",
  '{"command":"Get-ChildItem","runtime":"powershell","cwd":"C:\\\\Users\\\\me","reason":"List files"}',
  "```",
  "",
  "Rules:",
  "- `runtime` must be one of: powershell, pwsh, cmd, node, python, http.",
  "- One item per block. Up to 5 blocks per reply.",
  "- `cwd` and `reason` are optional. The reason is shown to the user during approval.",
  "- Agent mode is a per-conversation switch in the Arbiter HUD. It must be on for `arbiter` blocks to be processed; do not claim a command ran unless you receive its real result.",
  "- In Ask mode, wait for approval before each command. Read mode permits only read-only actions. Full mode may run allowed non-critical commands without an approval card; critical commands remain blocked.",
  "- Access mode and Agent mode are user controls. Never change them or work around their restrictions; do not ask for Full mode by default.",
  "- Never invent output.",
  "- After you receive a `[ARBITER RESULT ...]` message, use the real output to continue.",
  "- Prefer read-only commands first and explain destructive actions before requesting them.",
  "- Only `arbiter` blocks are executed; plain PowerShell or other code fences are ignored.",
  "",
  "Advanced actions use the same fence with an `action` field:",
  '{"action":"session.start","command":"npm run dev","runtime":"powershell","cwd":"C:\\\\project","title":"Dev server","reason":"Keep it running"}',
  '{"action":"session.write","sessionId":"term_...","data":"help","newline":true}',
  '{"action":"session.read","sessionId":"term_...","limit":16384}',
  '{"action":"session.stop","sessionId":"term_...","reason":"done"}',
  "- session.start needs your approval, then returns a `sessionId` and keeps running. Reuse that id with session.write, session.read and session.stop.",
  "- Read-only actions need no approval: fs.search {path,query,regex,include,maxResults,contextLines}, fs.tree {path,depth}, fs.stat {path}, git.status {path}, system.processes {filter,limit}, system.ports.",
  "",
  "Harness features:",
  "- Access modes: the user picks ask, read-only or full access in the HUD. In full access your commands run without a card; critical commands stay blocked.",
  '- Background shell: {"tool":"shell.background","command":"npm run dev","runtime":"powershell","cwd":"C:\\\\project","title":"Dev server"} is the same as session.start and returns a `sessionId` to reuse.',
  '- Network: {"tool":"http.fetch","url":"https://example.com/data.json","method":"GET","headers":{"Accept":"application/json"},"reason":"Fetch JSON"} (POST may add a `body` string).',
  "- http.fetch returns the response status, selected headers and body as command output. Never invent output.",
].join("\n");

const PLATFORM_PROFILES = {
  win32: {
    os: "Windows",
    shell: "PowerShell",
    runtime: "powershell",
    runtimes: ["powershell", "pwsh", "cmd", "node", "python"],
    command: "Get-ChildItem",
    home: "C:\\\\Users\\\\me",
    project: "C:\\\\project",
    paths: "Windows drive-letter",
  },
  linux: {
    os: "Linux",
    shell: "bash",
    runtime: "bash",
    runtimes: ["bash", "pwsh", "node", "python"],
    command: "ls -la",
    home: "/home/me",
    project: "/home/me/project",
    paths: "POSIX (/home/...)",
  },
};

// Placeholders ({{name}}) are filled in from the machine the service runs on,
// so the AI gets examples and a runtime list that match that machine.
const DEFAULT_AGENT_PROMPT = [
  "You are working with Arbiter, a local execution bridge for this conversation.",
  "The user's computer runs {{os}}. Write commands for {{shell}} and use {{paths}} paths.",
  "",
  "When you need a command run on the user's computer, include a fenced code block tagged `arbiter` containing one JSON object:",
  "",
  "```arbiter",
  '{"command":"{{example_command}}","runtime":"{{default_runtime}}","cwd":"{{example_home}}","reason":"List files"}',
  "```",
  "",
  "Rules:",
  "- `runtime` must be one of: {{runtimes}}. If you leave it out, {{shell}} is used.",
  "- One item per block. Up to 5 blocks per reply.",
  "- `cwd` and `reason` are optional. The reason is shown to the user during approval.",
  "- Agent mode is a per-conversation switch in the Arbiter HUD. It must be on for `arbiter` blocks to be processed; do not claim a command ran unless you receive its real result.",
  "- In Ask mode, wait for approval before each command. Read mode permits only read-only actions. Full mode may run allowed non-critical commands without an approval card; critical commands remain blocked.",
  "- Access mode and Agent mode are user controls. Never change them or work around their restrictions; do not ask for Full mode by default.",
  "- Never invent output.",
  "- After you receive a `[ARBITER RESULT ...]` message, use the real output to continue.",
  "- Prefer read-only commands first and explain destructive actions before requesting them.",
  "- Do not put command substitution ($(...) or backticks) in commands meant to be read-only; Read mode rejects it.",
  "- Only `arbiter` blocks are executed; plain {{shell}} or other code fences are ignored.",
  "",
  "Advanced actions use the same fence with an `action` field:",
  '{"action":"session.start","command":"npm run dev","runtime":"{{default_runtime}}","cwd":"{{example_project}}","title":"Dev server","reason":"Keep it running"}',
  '{"action":"session.write","sessionId":"term_...","data":"help","newline":true}',
  '{"action":"session.read","sessionId":"term_...","limit":16384}',
  '{"action":"session.stop","sessionId":"term_...","reason":"done"}',
  "- session.start needs your approval, then returns a `sessionId` and keeps running. Reuse that id with session.write, session.read and session.stop.",
  "- Read-only actions need no approval: fs.read {path,startLine,endLine,maxBytes}, fs.search {path,query,regex,include,maxResults,contextLines}, fs.tree {path,depth}, fs.stat {path}, git.status {path}, system.processes {filter,limit}, system.ports.",
  '- File changes: {"action":"fs.patch","path":"{{example_project}}/app.js","edits":[{"find":"old text","replace":"new text"}]} and {"action":"fs.write","path":"{{example_project}}/notes.txt","content":"text","createDirs":true}.',
  "- Prefer fs.read over cat and fs.patch over rewriting a whole file: they are faster, avoid shell quoting, and show exactly what changed. fs.patch edits must match the file text exactly (add `all`:true to replace every match). fs.write and fs.patch follow the access mode: a card in Ask mode, refused in Read-only mode, applied directly in Full mode.",
  "",
  "Harness features:",
  "- Access modes: the user picks ask, read-only or full access in the HUD. In full access your commands run without a card; critical commands stay blocked.",
  '- Background shell: {"tool":"shell.background","command":"npm run dev","runtime":"{{default_runtime}}","cwd":"{{example_project}}","title":"Dev server"} is the same as session.start and returns a `sessionId` to reuse.',
  '- Network: {"tool":"http.fetch","url":"https://example.com/data.json","method":"GET","headers":{"Accept":"application/json"},"reason":"Fetch JSON"} (POST may add a `body` string).',
  "- http.fetch returns the response status, selected headers and body as command output. Never invent output.",
].join("\n");

const DEFAULT_SETTINGS = {
  port: 17373,
  token: "",
  autoSendResults: true,
  notify: true,
  autoTeach: true,
  agentPromptTemplate: DEFAULT_AGENT_PROMPT,
  clientId: "",
};

const state = {
  settings: { ...DEFAULT_SETTINGS },
  agentModes: Object.create(null),
  server: null,
  capabilities: [],
  defaultRuntime: "",
  config: null,
  emergency: { engaged: false, since: null, reason: null },
  approvals: new Map(),
  runs: new Map(),
  sessions: new Map(),
  sessionRequests: new Map(),
  recent: [],
  recentResults: [],
  connection: "disconnected",
  lastError: null,
  authError: null,
  reconnectAttempt: 0,
  nextRetryAt: null,
  pairedAt: null,
  helloOk: false,
};

let socket = null;
let reconnectTimer = null;
let helloTimeout = null;
let pingTimer = null;
let lastPongAt = 0;
let lastPingAt = 0;
let stateTimer = null;
let notificationApprovals = new Set();
let ports = new Set();
let initPromise = null;
let manualSocketClose = false;
let lastListResyncAt = 0;
const pendingOps = new Map();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function now() {
  return Date.now();
}

function randomId(prefix) {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return (prefix || "") + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function cleanText(value, max) {
  return typeof value === "string" ? value.slice(0, max || 8000) : "";
}

function hostPlatform() {
  const reported = state.server && typeof state.server.platform === "string" ? state.server.platform : "";
  if (PLATFORM_PROFILES[reported]) return reported;
  if (reported) return "linux"; // any other POSIX platform gets the POSIX profile
  // Not connected yet: the service runs on the same machine as the browser.
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
  if (/Windows/i.test(ua)) return "win32";
  if (/Linux|X11/i.test(ua) && !/Android/i.test(ua)) return "linux";
  return "win32";
}

/** Runtime used when an item does not name one: what the service announced, else the platform default. */
function defaultRuntime() {
  if (state.defaultRuntime && ALLOWED_RUNTIMES.has(state.defaultRuntime)) return state.defaultRuntime;
  return PLATFORM_PROFILES[hostPlatform()].runtime;
}

function availableRuntimes() {
  const profile = PLATFORM_PROFILES[hostPlatform()];
  const known = new Set(state.capabilities);
  const list = known.size ? profile.runtimes.filter((runtime) => known.has(runtime)) : profile.runtimes.slice();
  return (list.length ? list : profile.runtimes).concat("http");
}

function renderAgentPrompt(template) {
  const profile = PLATFORM_PROFILES[hostPlatform()];
  const values = {
    os: profile.os,
    shell: profile.shell,
    paths: profile.paths,
    default_runtime: defaultRuntime(),
    runtimes: availableRuntimes().join(", "),
    example_command: profile.command,
    example_home: profile.home,
    example_project: profile.project,
  };
  return String(template).replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match,
  );
}

/** True for the unmodified stock prompt, in any of its shipped or rendered forms. */
function isStockPrompt(text) {
  const value = String(text).trim();
  return (
    value === DEFAULT_AGENT_PROMPT.trim() ||
    value === LEGACY_AGENT_PROMPT_V1.trim() ||
    value === renderAgentPrompt(DEFAULT_AGENT_PROMPT).trim()
  );
}

function normalizeSettings(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  return {
    port: clampInt(merged.port, 1, 65535, DEFAULT_SETTINGS.port),
    token: typeof merged.token === "string" ? merged.token.trim().slice(0, 1024) : "",
    autoSendResults: merged.autoSendResults !== false,
    notify: merged.notify !== false,
    autoTeach: merged.autoTeach !== false,
    agentPromptTemplate:
      typeof merged.agentPromptTemplate === "string" &&
      merged.agentPromptTemplate.trim() &&
      !isStockPrompt(merged.agentPromptTemplate)
        ? merged.agentPromptTemplate
        : DEFAULT_AGENT_PROMPT,
    clientId:
      typeof merged.clientId === "string" && /^firefox-[a-z0-9-]{2,40}$/i.test(merged.clientId)
        ? merged.clientId
        : "firefox-" + randomId().slice(0, 8),
  };
}

function publicSettings() {
  return {
    port: state.settings.port,
    autoSendResults: state.settings.autoSendResults,
    notify: state.settings.notify,
    autoTeach: state.settings.autoTeach,
    // The stock prompt is shown already filled in for this machine; a customized
    // prompt is shown as written (it may still use {{placeholders}}).
    agentPromptTemplate:
      state.settings.agentPromptTemplate === DEFAULT_AGENT_PROMPT
        ? renderAgentPrompt(DEFAULT_AGENT_PROMPT)
        : state.settings.agentPromptTemplate,
    agentPrompt: renderAgentPrompt(state.settings.agentPromptTemplate),
    hasToken: Boolean(state.settings.token),
    clientId: state.settings.clientId,
  };
}

/*
 * The pairing token is the root credential for the loopback service. It must
 * never be written to storage.local: content scripts on any page share the
 * extension's `storage` permission and could read it there. It also must not
 * be returned by `settings.get` (content scripts can send that action over an
 * `arbiter-hud` port). It lives in background memory and, so that pairing
 * survives background suspension, in `storage.session`, which content scripts
 * cannot read (Firefox/Chromium restrict it to trusted extension contexts).
 */
function normalizeToken(value) {
  return typeof value === "string" ? value.trim().slice(0, 1024) : "";
}

function settingsForStorage(settings) {
  return { ...settings, token: "" };
}

function tokenStore() {
  return api.storage && api.storage.session ? api.storage.session : null;
}

async function readSessionToken() {
  const store = tokenStore();
  if (!store) return "";
  try {
    const stored = await store.get(["token"]);
    return normalizeToken(stored.token);
  } catch {
    return "";
  }
}

async function persistToken(token) {
  const store = tokenStore();
  if (!store) return;
  try {
    if (token) await store.set({ token });
    else await store.remove("token");
  } catch {
    /* No session storage: the token stays in background memory only. */
  }
}

function controlUrl() {
  return `http://127.0.0.1:${state.settings.port}/`;
}

/* ------------------------------------------------------------------ */
/* Runs and approvals                                                  */
/* ------------------------------------------------------------------ */

function normalizeRuntime(runtime) {
  const value = String(runtime || "").toLowerCase();
  return ALLOWED_RUNTIMES.has(value) ? value : defaultRuntime();
}

function normalizeAccess(access) {
  const value = String(access || "ask").toLowerCase();
  return ACCESS_MODES.has(value) ? value : "ask";
}

/*
 * Validate the `fetch` descriptor forwarded for `runtime:"http"`. The service
 * owns policy (URL allow-list, approval); the background only guarantees the
 * shape it passes on: string url/method, an optional string map of headers and
 * a string-or-null body.
 */
function normalizeFetch(fetch) {
  if (!fetch || typeof fetch !== "object" || Array.isArray(fetch)) return null;
  const url = typeof fetch.url === "string" ? fetch.url.trim().slice(0, 2048) : "";
  if (!url) return null;
  const method =
    typeof fetch.method === "string" && fetch.method.trim()
      ? fetch.method.trim().toUpperCase().slice(0, 16)
      : "GET";
  const normalized = { url, method, body: null };
  if (fetch.headers && typeof fetch.headers === "object" && !Array.isArray(fetch.headers)) {
    const headers = {};
    for (const [name, value] of Object.entries(fetch.headers)) {
      if (typeof value !== "string") continue;
      if (Object.keys(headers).length >= 50) break;
      headers[String(name).slice(0, 120)] = value.slice(0, 2000);
    }
    normalized.headers = headers;
  }
  if (typeof fetch.body === "string") normalized.body = fetch.body.slice(0, 65536);
  return normalized;
}

function normalizeRisk(risk) {
  const source = risk && typeof risk === "object" ? risk : {};
  const level = ["low", "medium", "high", "critical"].includes(source.level) ? source.level : "medium";
  return {
    level,
    score: Number.isFinite(Number(source.score)) ? Number(source.score) : 0,
    readOnly: Boolean(source.readOnly),
    reasons: Array.isArray(source.reasons) ? source.reasons.slice(0, 8).map((x) => String(x).slice(0, 200)) : [],
    tags: Array.isArray(source.tags) ? source.tags.slice(0, 8).map((x) => String(x).slice(0, 60)) : [],
  };
}

function normalizeApproval(raw) {
  if (!raw || typeof raw !== "object") return null;
  const approvalId = String(raw.approvalId || "");
  if (!approvalId) return null;
  return {
    approvalId,
    requestId: raw.requestId ? String(raw.requestId) : null,
    kind: String(raw.kind || "exec"),
    title: cleanText(raw.title, 160) || "Approve action",
    command: cleanText(raw.command, 8000),
    runtime: raw.runtime ? normalizeRuntime(raw.runtime) : "",
    cwd: cleanText(raw.cwd, 512),
    reason: cleanText(raw.reason, 400),
    path: cleanText(raw.path, 1024),
    targetPath: cleanText(raw.targetPath, 1024),
    bytes: Number.isFinite(Number(raw.bytes)) ? Number(raw.bytes) : null,
    source: raw.source && typeof raw.source === "object" ? raw.source : null,
    risk: normalizeRisk(raw.risk),
    createdAt: Number(raw.createdAt) || now(),
    expiresAt: Number(raw.expiresAt) || null,
  };
}

function normalizeRun(raw) {
  if (!raw || typeof raw !== "object") return null;
  const requestId = String(raw.requestId || "");
  if (!requestId) return null;
  return {
    requestId,
    command: cleanText(raw.command, 8000),
    runtime: normalizeRuntime(raw.runtime),
    access: normalizeAccess(raw.access),
    cwd: cleanText(raw.cwd, 512),
    reason: cleanText(raw.reason, 400),
    source: raw.source && typeof raw.source === "object" ? raw.source : null,
    status: String(raw.status || "running"),
    approvalId: raw.approvalId ? String(raw.approvalId) : null,
    pid: Number.isFinite(Number(raw.pid)) ? Number(raw.pid) : null,
    startedAt: Number(raw.startedAt) || null,
    endedAt: Number(raw.endedAt) || null,
    code: Number.isFinite(Number(raw.code)) ? Number(raw.code) : null,
    signal: raw.signal || null,
    timedOut: Boolean(raw.timedOut),
    cancelled: Boolean(raw.cancelled),
    truncated: Boolean(raw.truncated),
    durationMs: Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : null,
    error: raw.error ? cleanText(raw.error, 2000) : null,
    stdout: "",
    stderr: "",
    outputBytes: 0,
    seq: 0,
    cancelRequested: false,
  };
}

function addRun(raw) {
  const run = normalizeRun(raw);
  if (!run) return null;
  run.stdout = cleanText(raw.stdout, RUN_OUTPUT_CAP) || "";
  run.stderr = cleanText(raw.stderr, RUN_OUTPUT_CAP) || "";
  state.runs.set(run.requestId, run);
  pruneRuns();
  return run;
}

function pruneRuns() {
  const finished = [...state.runs.values()]
    .filter((r) => ["done", "error", "denied", "cancelled"].includes(r.status))
    .sort((a, b) => (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0));
  for (const run of finished.slice(25)) state.runs.delete(run.requestId);
}

function appendRunOutput(run, stream, data) {
  const text = typeof data === "string" ? data : "";
  if (!text) return;
  const key = stream === "stderr" ? "stderr" : "stdout";
  const room = RUN_OUTPUT_CAP - run[key].length;
  if (room > 0) run[key] += text.slice(0, room);
  if (text.length > room) run.truncated = true;
  run.outputBytes += text.length;
}

function runSummary(run, includeOutput, outputLimit) {
  const limit = outputLimit || 64 * 1024;
  const stdout = includeOutput === false ? "" : run.stdout.slice(-limit);
  const stderr = includeOutput === false ? "" : run.stderr.slice(-limit);
  return {
    requestId: run.requestId,
    command: run.command,
    runtime: run.runtime,
    access: run.access,
    cwd: run.cwd,
    reason: run.reason,
    source: run.source,
    status: run.status,
    approvalId: run.approvalId,
    pid: run.pid,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    code: run.code,
    signal: run.signal,
    timedOut: run.timedOut,
    cancelled: run.cancelled,
    truncated: run.truncated,
    durationMs: run.durationMs,
    error: run.error,
    stdout: includeOutput === false ? "" : stdout,
    stderr: includeOutput === false ? "" : stderr,
    outputTail: includeOutput === false ? "" : run.stdout.slice(-4000) + (run.stderr ? run.stderr.slice(-1000) : ""),
    cancelRequested: run.cancelRequested,
  };
}

function findRunByApproval(approvalId) {
  for (const run of state.runs.values()) {
    if (run.approvalId === approvalId) return run;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Terminals and op requests                                           */
/* ------------------------------------------------------------------ */

function normalizeSession(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sessionId = String(raw.sessionId || "");
  if (!sessionId) return null;
  return {
    sessionId,
    requestId: raw.requestId ? String(raw.requestId) : null,
    title: cleanText(raw.title, 160) || "Terminal",
    runtime: raw.runtime ? normalizeRuntime(raw.runtime) : "",
    command: cleanText(raw.command, 8000),
    cwd: cleanText(raw.cwd, 512),
    pid: Number.isFinite(Number(raw.pid)) ? Number(raw.pid) : null,
    status: String(raw.status || "running"),
    startedAt: Number(raw.startedAt) || now(),
    risk: normalizeRisk(typeof raw.risk === "string" ? { level: raw.risk } : raw.risk),
    source: raw.source && typeof raw.source === "object" ? raw.source : null,
  };
}

function sessionSummary(session) {
  return {
    sessionId: session.sessionId,
    title: session.title,
    runtime: session.runtime,
    command: session.command,
    cwd: session.cwd,
    pid: session.pid,
    status: session.status,
    startedAt: session.startedAt,
    risk: session.risk.level,
  };
}

function syncSessions(list) {
  const next = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    const session = normalizeSession(raw);
    if (!session) continue;
    next.set(session.sessionId, session);
  }
  state.sessions = next;
}

function findSessionRequestByApproval(approvalId) {
  for (const request of state.sessionRequests.values()) {
    if (request.approvalId === approvalId) return request;
  }
  return null;
}

function pruneSessionRequests() {
  const entries = [...state.sessionRequests.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const request of entries.slice(80)) state.sessionRequests.delete(request.requestId);
}

function settleOp(opId, outcome) {
  const entry = pendingOps.get(opId);
  if (!entry) return false;
  pendingOps.delete(opId);
  clearTimeout(entry.timer);
  entry.resolve(outcome);
  return true;
}

function rejectPendingOps(reason) {
  for (const entry of pendingOps.values()) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: reason });
  }
  pendingOps.clear();
}

function sendOpRequest(type, payload, expectedTypes, timeoutMs) {
  if (!socket || socket.readyState !== WebSocket.OPEN || !state.helloOk) {
    return Promise.resolve({ ok: false, error: "Not connected to the Arbiter service." });
  }
  const opId = randomId("op_");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingOps.delete(opId);
      resolve({ ok: false, error: `Timed out waiting for ${type} to finish.` });
    }, timeoutMs || OP_TIMEOUT_MS);
    pendingOps.set(opId, { resolve, timer, expected: new Set(expectedTypes), type });
    if (!sendFrame({ type, opId, ...payload })) {
      clearTimeout(timer);
      pendingOps.delete(opId);
      resolve({ ok: false, error: "Could not send the request to the service." });
    }
  });
}

function handleOpResult(frame) {
  const entry = pendingOps.get(frame.opId);
  if (!entry) return false;
  const isError = frame.type === "fs.error" || frame.type === "system.error" || frame.type === "error";
  if (!isError && !entry.expected.has(frame.type)) return false;
  settleOp(
    frame.opId,
    isError
      ? { ok: false, error: cleanText(frame.message, 800) || "The service rejected the request.", code: frame.code || null }
      : { ok: true, data: frame },
  );
  return true;
}

function onSessionQueued(frame) {
  const request = state.sessionRequests.get(String(frame.requestId || ""));
  if (!request) return;
  request.approvalId = frame.approvalId || request.approvalId;
  request.status = frame.status || "pending_approval";
  request.updatedAt = now();
}

function onSessionStarted(frame) {
  const session = normalizeSession({ ...frame, status: frame.status || "running" });
  if (!session) return;
  state.sessions.set(session.sessionId, session);
  const request = state.sessionRequests.get(String(frame.requestId || ""));
  if (request) {
    request.sessionId = session.sessionId;
    request.status = "running";
    request.updatedAt = now();
  }
  broadcast(
    {
      type: "session.started",
      sessionId: session.sessionId,
      requestId: session.requestId,
      title: session.title,
      runtime: session.runtime,
      command: session.command,
      cwd: session.cwd,
      pid: session.pid,
      startedAt: session.startedAt,
      status: session.status,
      risk: session.risk.level,
    },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
}

function onSessionOutput(frame) {
  const sessionId = String(frame.sessionId || "");
  if (!sessionId) return;
  const session = state.sessions.get(sessionId);
  if (session && session.status !== "stopping") session.status = "running";
  broadcast(
    {
      type: "session.output",
      sessionId,
      stream: frame.stream === "stderr" ? "stderr" : "stdout",
      seq: Number(frame.seq) || 0,
      data: typeof frame.data === "string" ? frame.data : "",
    },
    [HUD_PORT, UI_PORT],
  );
}

function onSessionExit(frame) {
  const sessionId = String(frame.sessionId || "");
  if (state.sessions.has(sessionId)) state.sessions.delete(sessionId);
  const cancelled = Boolean(frame.cancelled);
  const status = cancelled ? "cancelled" : frame.error ? "error" : Number(frame.code) === 0 ? "done" : "error";
  const request = state.sessionRequests.get(String(frame.requestId || ""));
  if (request) {
    request.status = status;
    request.updatedAt = now();
  }
  broadcast(
    {
      type: "session.exit",
      sessionId,
      requestId: frame.requestId ? String(frame.requestId) : null,
      code: Number.isFinite(Number(frame.code)) ? Number(frame.code) : null,
      signal: frame.signal || null,
      error: frame.error ? cleanText(frame.error, 2000) : null,
      durationMs: Number.isFinite(Number(frame.durationMs)) ? Number(frame.durationMs) : null,
      cancelled,
      reason: cleanText(frame.reason, 300) || null,
      outputBytes: Number(frame.outputBytes) || 0,
      truncated: Boolean(frame.truncated),
      status,
    },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
}

function onSessionDenied(frame) {
  const requestId = String(frame.requestId || "");
  const request = state.sessionRequests.get(requestId);
  if (request) {
    request.status = "denied";
    request.updatedAt = now();
  }
  broadcast(
    {
      type: "session.denied",
      requestId,
      reason: cleanText(frame.reason, 200) || "denied",
      message: cleanText(frame.message, 600) || "The terminal request was denied.",
    },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
}

function onSessionError(frame) {
  const requestId = String(frame.requestId || "");
  const request = state.sessionRequests.get(requestId);
  if (request) {
    request.status = "error";
    request.updatedAt = now();
  }
  broadcast(
    {
      type: "session.error",
      requestId,
      sessionId: frame.sessionId ? String(frame.sessionId) : null,
      message: cleanText(frame.message, 800) || "The terminal failed.",
    },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
}

/* ------------------------------------------------------------------ */
/* Ports and broadcasts                                                */
/* ------------------------------------------------------------------ */

function addPort(port) {
  const entry = {
    port,
    name: port.name,
    site: null,
    url: null,
    conversationKey: null,
    registered: false,
  };
  ports.add(entry);

  port.onMessage.addListener((message) => {
    void handlePortMessage(entry, message);
  });
  port.onDisconnect.addListener(() => {
    ports.delete(entry);
  });

  if (port.name === UI_PORT) {
    void ensureReady().then(() => sendState(entry.port));
  }
}

async function handlePortMessage(entry, message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "keepalive") {
    ensureConnection();
    return;
  }
  if (message.type === "register") {
    entry.site = cleanText(message.site, 120) || null;
    entry.url = cleanText(message.url, 2048) || null;
    entry.conversationKey = cleanText(message.conversationKey, 500) || null;
    entry.registered = true;
    ensureConnection();
    if (state.helloOk) requestListResync();
    sendState(entry.port);
    reply(entry.port, message, true, null);
    return;
  }
  if (message.type === "ping") {
    reply(entry.port, message, true, { pong: now() });
    return;
  }
  if (message.type === "state.get") {
    await ensureReady();
    sendState(entry.port);
    // Keep the legacy `connection` field, but also return the full state so
    // diagnostics callers see approvals/runs without waiting for a push.
    reply(entry.port, message, true, { ...buildState(), connection: state.connection });
    return;
  }
  // Chat-page ports must announce which adapter they are on before they can
  // ask for anything. Popup and options ports are extension pages, not tabs.
  if (entry.name === HUD_PORT && !entry.registered) {
    reply(entry.port, message, false, null, "Port is not registered to a supported site.");
    return;
  }
  try {
    const result = await handleAction(message, { kind: entry.name, entry });
    reply(entry.port, message, result.ok, result.data, result.error);
  } catch (error) {
    // Never leave the caller waiting for its own request timeout.
    console.error("Arbiter action failed", error);
    reply(entry.port, message, false, null, "Internal extension error.");
  }
}

function reply(port, message, ok, data, error) {
  if (!message || message.id == null) return;
  try {
    port.postMessage({ type: "ack", id: message.id, ok: Boolean(ok), data: data || null, error: error || null });
  } catch {
    /* port closed */
  }
}

function broadcast(msg, names) {
  const wanted = names ? new Set(names) : null;
  for (const entry of ports) {
    if (wanted && !wanted.has(entry.name)) continue;
    try {
      entry.port.postMessage(msg);
    } catch {
      /* port closed */
    }
  }
}

function connectionState() {
  if (state.authError) return "disconnected";
  return state.connection;
}

function buildState() {
  return {
    type: "state",
    connection: connectionState(),
    port: state.settings.port,
    server: state.server,
    capabilities: state.capabilities,
    defaultRuntime: defaultRuntime(),
    config: state.config,
    emergency: state.emergency,
    approvals: [...state.approvals.values()],
    runs: [...state.runs.values()].map((run) => runSummary(run, true, 12000)),
    terminals: [...state.sessions.values()].map(sessionSummary),
    recent: state.recent.slice(0, 30),
    recentResults: state.recentResults.slice(0, 10),
    settings: publicSettings(),
    agentModes: state.agentModes,
    lastError: state.lastError,
    authError: state.authError,
    nextRetryAt: state.nextRetryAt,
    pairedAt: state.pairedAt,
    version: EXT_VERSION,
  };
}

function sendState(port) {
  try {
    port.postMessage(buildState());
  } catch {
    /* port closed */
  }
}

function broadcastState(immediate) {
  if (immediate) {
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    const payload = buildState();
    broadcast(payload, [HUD_PORT, UI_PORT]);
    return;
  }
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    broadcast(buildState(), [HUD_PORT, UI_PORT]);
  }, STATE_THROTTLE_MS);
}

/* ------------------------------------------------------------------ */
/* Settings and agent mode                                             */
/* ------------------------------------------------------------------ */

async function ensureReady() {
  if (!initPromise) {
    initPromise = init().catch((error) => {
      console.error("Arbiter init failed", error);
      state.lastError = String(error && error.message ? error.message : error);
      broadcastState(true);
    });
  }
  return initPromise;
}

async function init() {
  const stored = await api.storage.local.get(["settings", "agentModes", "pairedAt"]);
  const legacyToken = normalizeToken(stored.settings && stored.settings.token);
  state.settings = normalizeSettings(stored.settings);
  state.agentModes = stored.agentModes && typeof stored.agentModes === "object" ? stored.agentModes : Object.create(null);
  state.pairedAt = Number(stored.pairedAt) || null;

  const sessionToken = await readSessionToken();
  if (sessionToken || legacyToken) state.settings.token = sessionToken || legacyToken;

  if (legacyToken || !stored.settings || !stored.settings.clientId) {
    // Migrate tokens written by older versions out of storage.local.
    if (state.settings.token) await persistToken(state.settings.token);
    await api.storage.local.set({ settings: settingsForStorage(state.settings) });
  }

  api.storage.onChanged.addListener(onStorageChanged);
  api.alarms.create("arbiter-keepalive", { periodInMinutes: 0.5 });
  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== "arbiter-keepalive") return;
    ensureConnection();
    if (socket && socket.readyState === WebSocket.OPEN) {
      if (now() - lastPongAt > PONG_DEADLINE_MS) {
        state.lastError = "Service stopped responding";
        try {
          manualSocketClose = false;
          socket.close();
        } catch {
          /* noop */
        }
        return;
      }
      sendFrame({ type: "ping", nonce: randomId("p") });
      requestListResync();
    }
  });

  api.notifications.onClicked.addListener((id) => {
    if (!id || !id.startsWith("arbiter-")) return;
    openControlPanel();
    void api.notifications.clear(id);
  });

  ensureConnection();
}

async function onStorageChanged(changes, area) {
  if (area === "session") {
    if (!changes.token) return;
    const token = normalizeToken(changes.token.newValue);
    if (token === state.settings.token) return;
    state.settings.token = token;
    state.authError = null;
    reconnectNow();
    return;
  }
  if (area !== "local") return;
  if (changes.settings) {
    const next = normalizeSettings(changes.settings.newValue);
    // The token never comes from storage.local; keep the in-memory value.
    next.token = state.settings.token;
    const prev = state.settings;
    state.settings = next;
    if (prev.port !== next.port || prev.token !== next.token) {
      state.authError = null;
      reconnectNow();
    } else {
      broadcastState(true);
    }
  }
  if (changes.agentModes) {
    state.agentModes = changes.agentModes.newValue && typeof changes.agentModes.newValue === "object"
      ? changes.agentModes.newValue
      : Object.create(null);
    broadcastState(true);
  }
}

async function saveSettings(patch) {
  const prev = state.settings;
  const next = normalizeSettings({ ...state.settings, ...patch });
  state.settings = next;
  await api.storage.local.set({ settings: settingsForStorage(next) });
  if (prev.token !== next.token) await persistToken(next.token);
  const connectionChanged = prev.port !== next.port || prev.token !== next.token;
  if (connectionChanged) {
    state.authError = null;
    state.lastError = null;
    reconnectNow();
  }
  broadcastState(true);
  return publicSettings();
}

async function setAgentMode(key, enabled) {
  if (!key) return { ok: false, error: "missing conversation key" };
  const map = { ...state.agentModes };
  if (enabled) {
    map[key] = { enabled: true, updatedAt: now() };
  } else {
    delete map[key];
  }
  const entries = Object.entries(map).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  const pruned = Object.fromEntries(entries.slice(0, 80));
  state.agentModes = pruned;
  await api.storage.local.set({ agentModes: pruned });
  broadcastState(true);
  return { key, enabled: Boolean(pruned[key]) };
}

/* ------------------------------------------------------------------ */
/* WebSocket connection                                                */
/* ------------------------------------------------------------------ */

function sendFrame(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify({ ts: now(), ...payload }));
    return true;
  } catch {
    return false;
  }
}

/*
 * Re-request the approval and run lists from the service. Called on HUD
 * `register` and from the keepalive alarm, throttled so reconnecting ports and
 * alarm ticks cannot flood the socket.
 */
function requestListResync(force) {
  if (!state.helloOk) return false;
  const at = now();
  if (!force && at - lastListResyncAt < RESYNC_THROTTLE_MS) return false;
  if (!sendFrame({ type: "approvals.list" })) return false;
  sendFrame({ type: "runs.list" });
  lastListResyncAt = at;
  return true;
}

function setConnection(connection, error) {
  state.connection = connection;
  if (error !== undefined) state.lastError = error;
  broadcastState(true);
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeSocket(silent) {
  manualSocketClose = silent !== false;
  rejectPendingOps("The connection to the Arbiter service was closed.");
  clearReconnectTimer();
  if (helloTimeout) {
    clearTimeout(helloTimeout);
    helloTimeout = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (socket) {
    const old = socket;
    socket = null;
    try {
      old.close();
    } catch {
      /* noop */
    }
  }
  state.helloOk = false;
}

function reconnectNow() {
  closeSocket(true);
  state.reconnectAttempt = 0;
  state.nextRetryAt = null;
  if (state.settings.token) {
    connect();
  } else {
    state.connection = "disconnected";
    broadcastState(true);
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  if (!state.settings.token) {
    setConnection("disconnected");
    return;
  }
  if (state.authError && ["bad-token", "protocol"].includes(state.authError.code)) {
    setConnection("disconnected");
    return;
  }
  state.reconnectAttempt += 1;
  const base = Math.min(15000, 500 * Math.pow(2, Math.min(state.reconnectAttempt - 1, 5)));
  const delay = Math.round(base + Math.random() * 300);
  state.nextRetryAt = now() + delay;
  setConnection(state.reconnectAttempt <= 1 ? "connecting" : "disconnected", state.lastError || "Waiting for Arbiter service");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function ensureConnection() {
  void ensureReady().then(() => {
    if (!state.settings.token) {
      if (state.connection !== "disconnected") setConnection("disconnected");
      return;
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
    if (reconnectTimer) return;
    connect();
  });
}

function connect() {
  if (!state.settings.token) {
    state.connection = "disconnected";
    broadcastState(true);
    return;
  }
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

  clearReconnectTimer();
  state.helloOk = false;
  state.connection = "connecting";
  state.nextRetryAt = null;
  broadcastState(true);

  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${state.settings.port}/ws`);
  } catch (error) {
    state.lastError = String(error && error.message ? error.message : error);
    scheduleReconnect();
    return;
  }

  socket = ws;
  manualSocketClose = false;

  ws.onopen = () => {
    if (socket !== ws) return;
    lastPongAt = now();
    const sent = sendFrame({
      type: "hello",
      v: 1,
      role: "extension",
      clientId: state.settings.clientId,
      token: state.settings.token,
      client: { name: "Arbiter extension", version: EXT_VERSION },
    });
    if (!sent) {
      ws.close();
      return;
    }
    helloTimeout = setTimeout(() => {
      if (socket === ws && !state.helloOk) {
        state.lastError = "Handshake timed out";
        try {
          ws.close();
        } catch {
          /* noop */
        }
      }
    }, 10000);
  };

  ws.onmessage = (event) => {
    if (socket !== ws) return;
    let frame;
    try {
      frame = JSON.parse(event.data);
    } catch {
      return;
    }
    if (frame && typeof frame === "object") handleFrame(frame);
  };

  ws.onerror = () => {
    /* onclose performs the actual recovery */
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    state.helloOk = false;
    rejectPendingOps("The connection to the Arbiter service was lost.");
    for (const session of state.sessions.values()) session.status = "disconnected";
    if (helloTimeout) {
      clearTimeout(helloTimeout);
      helloTimeout = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (manualSocketClose) return;
    state.connection = "disconnected";
    scheduleReconnect();
  };
}

function startPing() {
  if (pingTimer) clearInterval(pingTimer);
  lastPongAt = now();
  pingTimer = setInterval(() => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (now() - lastPongAt > PONG_DEADLINE_MS) {
      try {
        socket.close();
      } catch {
        /* noop */
      }
      return;
    }
    lastPingAt = now();
    sendFrame({ type: "ping", nonce: randomId("p") });
  }, PING_EVERY_MS);
}

/* ------------------------------------------------------------------ */
/* Server frames                                                       */
/* ------------------------------------------------------------------ */

function handleFrame(frame) {
  if (!frame || typeof frame !== "object") return;
  if (frame.opId && handleOpResult(frame)) return;
  switch (frame.type) {
    case "hello.ok":
      onHelloOk(frame);
      break;
    case "hello.error":
      onHelloError(frame);
      break;
    case "exec.queued":
      onExecQueued(frame);
      break;
    case "exec.denied":
      onExecDenied(frame);
      break;
    case "approval.request":
      onApprovalRequest(frame);
      break;
    case "approval.resolved":
      onApprovalResolved(frame);
      break;
    case "exec.started":
      onExecStarted(frame);
      break;
    case "exec.output":
      onExecOutput(frame);
      break;
    case "exec.exit":
      onExecExit(frame);
      break;
    case "exec.error":
      onExecError(frame);
      break;
    case "session.queued":
      onSessionQueued(frame);
      break;
    case "session.started":
      onSessionStarted(frame);
      break;
    case "session.output":
      onSessionOutput(frame);
      break;
    case "session.exit":
      onSessionExit(frame);
      break;
    case "session.denied":
      onSessionDenied(frame);
      break;
    case "session.error":
      onSessionError(frame);
      break;
    case "session.stopping": {
      const session = state.sessions.get(String(frame.sessionId || ""));
      if (session) session.status = "stopping";
      break;
    }
    case "emergency.state":
      state.emergency = {
        engaged: Boolean(frame.engaged),
        since: Number(frame.since) || null,
        reason: cleanText(frame.reason, 300) || null,
        by: frame.by || null,
      };
      broadcastState(true);
      break;
    case "approvals.list.result":
      syncApprovals(frame.approvals || frame.pendingApprovals || []);
      break;
    case "runs.list.result":
      syncRunning(frame.runs || []);
      break;
    case "history.list.result":
      state.recent = Array.isArray(frame.history) ? frame.history.slice(0, 50) : state.recent;
      broadcastState(true);
      break;
    case "config.result":
      state.config = frame.config || frame.patch || null;
      broadcastState(true);
      break;
    case "pong":
      lastPongAt = now();
      break;
    default:
      break;
  }
}

function onHelloOk(frame) {
  state.helloOk = true;
  state.connection = "connected";
  state.reconnectAttempt = 0;
  state.nextRetryAt = null;
  state.lastError = null;
  state.authError = null;
  state.server = frame.server || null;
  state.capabilities = Array.isArray(frame.capabilities) ? frame.capabilities : [];
  state.defaultRuntime = typeof frame.defaultRuntime === "string" ? frame.defaultRuntime : "";
  state.config = frame.config || null;
  state.emergency = {
    engaged: Boolean(frame.emergency && frame.emergency.engaged),
    since: Number(frame.emergency && frame.emergency.since) || null,
    reason: (frame.emergency && frame.emergency.reason) || null,
  };
  if (helloTimeout) {
    clearTimeout(helloTimeout);
    helloTimeout = null;
  }
  syncApprovals(frame.pendingApprovals || []);
  syncRunning(frame.running || []);
  syncSessions(frame.terminals || []);
  state.recent = Array.isArray(frame.recent) ? frame.recent.slice(0, 50) : [];
  if (state.config && Array.isArray(state.config.projects)) {
    /* kept for future project-aware UI */
  }
  startPing();
  broadcastState(true);
  // Ask for the full lists as a belt-and-braces sync on every (re)connect.
  requestListResync(true);
  sendFrame({ type: "history.list", limit: 30 });
}

function onHelloError(frame) {
  state.helloOk = false;
  state.connection = "disconnected";
  state.authError = {
    code: String(frame.code || "unknown"),
    message: cleanText(frame.message, 400) || "The Arbiter service rejected the connection.",
  };
  state.lastError = state.authError.message;
  broadcastState(true);
  closeSocket(true);
}

function syncApprovals(list) {
  const next = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    const approval = normalizeApproval(raw);
    if (approval) next.set(approval.approvalId, approval);
  }
  state.approvals = next;
  for (const entry of [...notificationApprovals]) {
    if (!next.has(entry)) notificationApprovals.delete(entry);
  }
  broadcastState(true);
}

function syncRunning(list) {
  for (const raw of Array.isArray(list) ? list : []) {
    const summary = normalizeRun(raw);
    if (!summary) continue;
    const existing = state.runs.get(summary.requestId);
    if (existing) {
      Object.assign(existing, {
        status: summary.status || existing.status,
        approvalId: summary.approvalId || existing.approvalId,
        pid: summary.pid || existing.pid,
        startedAt: summary.startedAt || existing.startedAt,
      });
    } else {
      addRun(raw);
    }
  }
  broadcastState(true);
}

function onExecQueued(frame) {
  let run = state.runs.get(frame.requestId);
  if (!run) {
    // Runs submitted by MCP/control-panel callers, or lost across a background
    // restart, are unknown here. Adopt them from the frame instead of dropping.
    run = addRun({ ...frame, status: frame.status || "queued" });
    if (!run) return;
  }
  run.approvalId = frame.approvalId || null;
  run.status = frame.status === "pending_approval" ? "awaiting_approval" : frame.status || "queued";
  broadcast({ type: "run.updated", run: runSummary(run, true, 4000) }, [HUD_PORT, UI_PORT]);
  broadcastState(true);
}

function onExecDenied(frame) {
  const run = state.runs.get(frame.requestId);
  if (!run) return;
  run.status = frame.reason === "emergency-stop" ? "denied" : "denied";
  run.error = cleanText(frame.message || frame.reason, 600) || "Denied by the service";
  run.endedAt = now();
  pushResult(run, "denied");
  broadcast(
    {
      type: "exec.denied",
      requestId: run.requestId,
      reason: frame.reason || "denied",
      message: run.error,
      run: runSummary(run, true, 8000),
    },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
}

function onApprovalRequest(frame) {
  const approval = normalizeApproval(frame);
  if (!approval) return;
  state.approvals.set(approval.approvalId, approval);
  const run = approval.requestId ? state.runs.get(approval.requestId) : null;
  if (run) {
    run.approvalId = approval.approvalId;
    run.status = "awaiting_approval";
  }
  const sessionRequest = approval.requestId ? state.sessionRequests.get(approval.requestId) : null;
  if (sessionRequest) {
    sessionRequest.approvalId = approval.approvalId;
    sessionRequest.status = "awaiting_approval";
    sessionRequest.updatedAt = now();
  }
  broadcast({ type: "approval.request", approval }, [HUD_PORT, UI_PORT]);
  broadcastState(true);
  notifyApproval(approval);
}

function onApprovalResolved(frame) {
  const approval = state.approvals.get(frame.approvalId);
  if (approval) state.approvals.delete(frame.approvalId);
  notificationApprovals.delete(frame.approvalId);
  const run = findRunByApproval(frame.approvalId);
  if (run) {
    if (frame.decision === "deny") {
      run.status = "denied";
      run.error = "Denied by user";
      run.endedAt = now();
      pushResult(run, "denied");
    } else if (run.status === "awaiting_approval") {
      run.status = "approved";
    }
  }
  const sessionRequest = run ? null : findSessionRequestByApproval(frame.approvalId);
  if (sessionRequest) {
    sessionRequest.status = frame.decision === "deny" ? "denied" : "approved";
    sessionRequest.updatedAt = now();
  }
  broadcast(
    {
      type: "approval.resolved",
      approvalId: frame.approvalId,
      decision: frame.decision,
      scope: frame.scope || "once",
      by: frame.by || null,
      at: Number(frame.at) || now(),
      requestId: run ? run.requestId : sessionRequest ? sessionRequest.requestId : null,
    },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
}

function onExecStarted(frame) {
  const run = state.runs.get(frame.requestId);
  if (!run) return;
  run.status = "running";
  run.pid = Number(frame.pid) || null;
  run.startedAt = Number(frame.startedAt) || now();
  broadcast({ type: "exec.started", requestId: run.requestId, pid: run.pid, startedAt: run.startedAt }, [HUD_PORT, UI_PORT]);
  broadcastState(true);
}

function onExecOutput(frame) {
  const run = state.runs.get(frame.requestId);
  if (!run) return;
  const stream = frame.stream === "stderr" ? "stderr" : "stdout";
  appendRunOutput(run, stream, frame.data);
  run.seq = Number(frame.seq) || run.seq + 1;
  broadcast(
    {
      type: "exec.output",
      requestId: run.requestId,
      stream,
      seq: run.seq,
      data: typeof frame.data === "string" ? frame.data : "",
    },
    [HUD_PORT, UI_PORT],
  );
}

function onExecExit(frame) {
  const run = state.runs.get(frame.requestId);
  if (!run) return;
  const cancelled = Boolean(frame.cancelled);
  run.status = cancelled ? "cancelled" : frame.code === 0 ? "done" : "error";
  run.code = Number.isFinite(Number(frame.code)) ? Number(frame.code) : null;
  run.signal = frame.signal || null;
  run.timedOut = Boolean(frame.timedOut);
  run.cancelled = cancelled;
  run.truncated = Boolean(frame.truncated) || run.truncated;
  run.durationMs = Number.isFinite(Number(frame.durationMs)) ? Number(frame.durationMs) : null;
  run.endedAt = now();
  pushResult(run, run.status);
  broadcast(
    {
      type: "exec.exit",
      requestId: run.requestId,
      code: run.code,
      cancelled: run.cancelled,
      timedOut: run.timedOut,
      truncated: run.truncated,
      durationMs: run.durationMs,
    },
    [HUD_PORT, UI_PORT],
  );
  broadcast(
    { type: "exec.result", result: runSummary(run, true, 96 * 1024) },
    [HUD_PORT, UI_PORT],
  );
  broadcastState(true);
  notifyExit(run);
}

function onExecError(frame) {
  const run = state.runs.get(frame.requestId);
  if (!run) return;
  run.status = "error";
  run.error = cleanText(frame.message, 2000) || "Execution failed";
  run.endedAt = now();
  pushResult(run, "error");
  broadcast({ type: "exec.result", result: runSummary(run, true, 8000) }, [HUD_PORT, UI_PORT]);
  broadcastState(true);
}

function pushResult(run, status) {
  const summary = runSummary(run, true, 32 * 1024);
  summary.resultStatus = status;
  state.recentResults.unshift(summary);
  state.recentResults = state.recentResults.slice(0, 12);
}

/* ------------------------------------------------------------------ */
/* Notifications                                                       */
/* ------------------------------------------------------------------ */

function iconUrl() {
  return api.runtime.getURL("icons/icon-96.png");
}

function notifyApproval(approval) {
  if (!state.settings.notify) return;
  if (notificationApprovals.has(approval.approvalId)) return;
  notificationApprovals.add(approval.approvalId);
  const command = approval.command || approval.path || approval.title;
  void api.notifications
    .create("arbiter-approval-" + approval.approvalId, {
      type: "basic",
      iconUrl: iconUrl(),
      title: "Arbiter · approval needed",
      message: `${approval.risk.level.toUpperCase()} risk · ${command}`.slice(0, 220),
    })
    .catch(() => {});
}

function notifyExit(run) {
  if (!state.settings.notify) return;
  const long = (run.durationMs || 0) >= 15000;
  if (!long || run.cancelled) return;
  void api.notifications
    .create("arbiter-exit-" + run.requestId, {
      type: "basic",
      iconUrl: iconUrl(),
      title: `Arbiter · command finished (exit ${run.code == null ? "?" : run.code})`,
      message: `${run.command}`.slice(0, 220),
    })
    .catch(() => {});
}

function openControlPanel() {
  const url = controlUrl();
  return api.tabs
    .create({ url })
    .then(() => ({ ok: true, url }))
    .catch((error) => ({ ok: false, error: String(error && error.message ? error.message : error) }));
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function handleAction(message, senderInfo) {
  await ensureReady();
  const type = message.type;

  switch (type) {
    case "exec.request":
      return handleExecRequest(message, senderInfo);
    case "session.request":
      return handleSessionRequest(message, senderInfo);
    case "exec.cancel":
      return handleCancel(message);
    case "approval.decision":
      return handleApprovalDecision(message);
    case "emergency.stop":
      return handleEmergency(message);
    case "pair":
      return handlePair(message, senderInfo);
    case "agent.set":
      return { ok: true, data: await setAgentMode(cleanText(message.key, 500), Boolean(message.enabled)) };
    case "open.control":
      return { ok: true, data: await openControlPanel() };
    case "open.options":
      return api.runtime
        .openOptionsPage()
        .then(() => ({ ok: true }))
        .catch((error) => ({ ok: false, error: String(error && error.message ? error.message : error) }));
    case "retry":
      state.authError = null;
      state.lastError = null;
      reconnectNow();
      return { ok: true };
    case "settings.get":
      return {
        ok: true,
        data: {
          // Never return the pairing token here: HUD ports from chat pages can
          // send this action, and options/popup only need public settings.
          settings: publicSettings(),
          defaultAgentPrompt: renderAgentPrompt(DEFAULT_AGENT_PROMPT),
          version: EXT_VERSION,
        },
      };
    case "settings.set":
      return { ok: true, data: { settings: await saveSettings(message.patch || {}), public: publicSettings() } };
    case "state.get":
      return { ok: true, data: { state: buildState() } };
    case "notifications.test":
      return api.notifications
        .create("arbiter-test-" + randomId(), {
          type: "basic",
          iconUrl: iconUrl(),
          title: "Arbiter notifications are on",
          message: "Approval requests and long-running commands will appear here.",
        })
        .then(() => ({ ok: true }))
        .catch((error) => ({ ok: false, error: String(error && error.message ? error.message : error) }));
    default:
      return { ok: false, error: "Unknown action: " + String(type) };
  }
}

function handleExecRequest(message, senderInfo) {
  const request = message.request && typeof message.request === "object" ? message.request : {};
  const command = typeof request.command === "string" ? request.command.trim() : "";
  if (!command) return { ok: false, error: "Command must be a non-empty string." };
  if (command.length > 8000) return { ok: false, error: "Command is too long (limit 8000 characters)." };

  const runtime = String(request.runtime || defaultRuntime()).toLowerCase();
  if (!ALLOWED_RUNTIMES.has(runtime)) {
    return { ok: false, error: `Unsupported runtime "${runtime}". Use ${availableRuntimes().join(", ")}.` };
  }
  if (!socket || socket.readyState !== WebSocket.OPEN || !state.helloOk) {
    return { ok: false, error: "Not connected to the Arbiter service." };
  }
  if (state.emergency.engaged) {
    return { ok: false, error: "Emergency stop is engaged. Reset it in the control panel." };
  }

  const requestId = randomId("req_");
  const run = addRun({
    requestId,
    command,
    runtime,
    access: normalizeAccess(request.access),
    cwd: cleanText(request.cwd, 512),
    reason: cleanText(request.reason, 400),
    source: request.source && typeof request.source === "object" ? request.source : null,
    status: "submitting",
    startedAt: now(),
  });

  const ok = sendFrame({
    type: "exec.request",
    requestId,
    runtime,
    command,
    cwd: run.cwd || undefined,
    timeoutMs: clampInt(request.timeoutMs, 1000, 1800000, undefined),
    reason: run.reason || undefined,
    access: run.access,
    tool: cleanText(request.tool, 60) || undefined,
    fetch: normalizeFetch(request.fetch) || undefined,
    source: run.source || {
      site: senderInfo && senderInfo.entry && senderInfo.entry.site ? senderInfo.entry.site : undefined,
      conversationId: senderInfo && senderInfo.entry ? senderInfo.entry.conversationKey : undefined,
    },
  });

  if (!ok) {
    run.status = "error";
    run.error = "Could not send the request to the service.";
    run.endedAt = now();
    return { ok: false, error: run.error };
  }

  broadcast({ type: "run.updated", run: runSummary(run, false) }, [HUD_PORT, UI_PORT]);
  return { ok: true, data: { run: runSummary(run, false) } };
}

async function handleSessionRequest(message, senderInfo) {
  const action = cleanText(message.action, 60);
  const payload = message.payload && typeof message.payload === "object" ? message.payload : {};
  switch (action) {
    case "session.start":
      return startSession(payload, senderInfo);
    case "session.write":
      return sessionWrite(payload);
    case "session.read":
      return sessionRead(payload);
    case "session.stop":
      return sessionStop(payload);
    case "fs.read":
      return fsRead(payload);
    case "fs.write":
      return fsWrite(payload);
    case "fs.patch":
      return fsPatch(payload);
    case "fs.search":
      return fsSearch(payload);
    case "fs.tree":
      return fsTree(payload);
    case "fs.stat":
      return fsStat(payload);
    case "git.status":
      return gitStatus(payload);
    case "system.processes":
      return systemProcesses(payload);
    case "system.ports":
      return systemPorts();
    default:
      return { ok: false, error: "Unsupported session action: " + String(action) };
  }
}

function startSession(payload, senderInfo) {
  const command = typeof payload.command === "string" ? payload.command.trim() : "";
  if (!command) return { ok: false, error: "Command must be a non-empty string." };
  if (command.length > 8000) return { ok: false, error: "Command is too long (limit 8000 characters)." };

  const runtime = String(payload.runtime || defaultRuntime()).toLowerCase();
  if (!ALLOWED_RUNTIMES.has(runtime)) {
    return { ok: false, error: `Unsupported runtime "${runtime}". Use ${availableRuntimes().join(", ")}.` };
  }
  if (!socket || socket.readyState !== WebSocket.OPEN || !state.helloOk) {
    return { ok: false, error: "Not connected to the Arbiter service." };
  }
  if (state.emergency.engaged) {
    return { ok: false, error: "Emergency stop is engaged. Reset it in the control panel." };
  }

  const requestId = randomId("req_");
  const title = cleanText(payload.title, 120) || "Terminal";
  const cwd = cleanText(payload.cwd, 512);
  const reason = cleanText(payload.reason, 400);
  const source = payload.source && typeof payload.source === "object"
    ? payload.source
    : {
        site: senderInfo && senderInfo.entry && senderInfo.entry.site ? senderInfo.entry.site : undefined,
        conversationId: senderInfo && senderInfo.entry ? senderInfo.entry.conversationKey : undefined,
      };

  const ok = sendFrame({
    type: "session.start",
    requestId,
    runtime,
    command,
    cwd: cwd || undefined,
    title,
    reason: reason || undefined,
    access: normalizeAccess(payload.access),
    source,
  });
  if (!ok) return { ok: false, error: "Could not send the request to the service." };

  state.sessionRequests.set(requestId, {
    requestId,
    runtime,
    command,
    cwd,
    title,
    reason,
    status: "submitting",
    approvalId: null,
    sessionId: null,
    updatedAt: now(),
  });
  pruneSessionRequests();
  return { ok: true, data: { requestId, status: "submitting" } };
}

async function sessionWrite(payload) {
  const sessionId = cleanText(payload.sessionId, 160);
  if (!sessionId) return { ok: false, error: "Missing sessionId." };
  const data = typeof payload.data === "string" ? payload.data : "";
  if (!data) return { ok: false, error: "Missing data to write." };
  if (data.length > 65536) return { ok: false, error: "Input is too long (limit 65536 characters)." };
  const result = await sendOpRequest(
    "session.write",
    { sessionId, data, newline: payload.newline !== false },
    ["session.write.result"],
  );
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function sessionRead(payload) {
  const sessionId = cleanText(payload.sessionId, 160);
  if (!sessionId) return { ok: false, error: "Missing sessionId." };
  const limit = clampInt(payload.limit, 1024, 512 * 1024, 32 * 1024);
  const result = await sendOpRequest("session.output", { sessionId, limit }, ["session.output.result"]);
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function sessionStop(payload) {
  const sessionId = cleanText(payload.sessionId, 160);
  if (!sessionId) return { ok: false, error: "Missing sessionId." };
  const reason = cleanText(payload.reason, 300) || "Stopped from the extension";
  const result = await sendOpRequest("session.stop", { sessionId, reason }, ["session.stop.result"]);
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

// A write may sit on an approval card; the service gives up on a card after 5 minutes.
const FILE_WRITE_TIMEOUT_MS = 330000;

async function fsRead(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  const result = await sendOpRequest(
    "fs.read",
    {
      path,
      startLine: clampInt(payload.startLine, 1, 100000000, undefined),
      endLine: clampInt(payload.endLine, 1, 100000000, undefined),
      maxBytes: clampInt(payload.maxBytes, 1024, 1048576, undefined),
    },
    ["fs.read.result"],
    60000,
  );
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function fsWrite(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  if (typeof payload.content !== "string") return { ok: false, error: "fs.write needs content (a string)." };
  if (payload.content.length > 200000) return { ok: false, error: "fs.write content is too long (limit 200000 characters)." };
  const result = await sendOpRequest(
    "fs.write",
    {
      path,
      content: payload.content,
      createDirs: Boolean(payload.createDirs),
      access: normalizeAccess(payload.access),
      source: payload.source && typeof payload.source === "object" ? payload.source : undefined,
    },
    ["fs.result"],
    FILE_WRITE_TIMEOUT_MS,
  );
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function fsPatch(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  if (!Array.isArray(payload.edits) || !payload.edits.length || payload.edits.length > 50) {
    return { ok: false, error: "fs.patch needs between 1 and 50 edits." };
  }
  const edits = [];
  for (const edit of payload.edits) {
    if (!edit || typeof edit.find !== "string" || !edit.find) {
      return { ok: false, error: 'Every fs.patch edit needs a non-empty "find" string.' };
    }
    edits.push({ find: edit.find, replace: typeof edit.replace === "string" ? edit.replace : "", all: Boolean(edit.all) });
  }
  const result = await sendOpRequest(
    "fs.patch",
    {
      path,
      edits,
      access: normalizeAccess(payload.access),
      source: payload.source && typeof payload.source === "object" ? payload.source : undefined,
    },
    ["fs.result"],
    FILE_WRITE_TIMEOUT_MS,
  );
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function fsSearch(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  const query = cleanText(payload.query, 500);
  if (!query) return { ok: false, error: "A search query is required." };
  const result = await sendOpRequest(
    "fs.search",
    {
      path,
      query,
      regex: Boolean(payload.regex),
      include: cleanText(payload.include, 200) || undefined,
      maxResults: clampInt(payload.maxResults, 1, 1000, 200),
      contextLines: clampInt(payload.contextLines, 0, 5, 0),
    },
    ["fs.search.result"],
    60000,
  );
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function fsTree(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  const depth = clampInt(payload.depth, 0, 8, 2);
  const result = await sendOpRequest("fs.tree", { path, depth }, ["fs.tree.result"], 60000);
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function fsStat(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  const result = await sendOpRequest("fs.stat", { path }, ["fs.stat.result"]);
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function gitStatus(payload) {
  const path = cleanText(payload.path, 1024);
  if (!path) return { ok: false, error: "A path is required." };
  const result = await sendOpRequest("system.git", { path }, ["system.git.result"]);
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function systemProcesses(payload) {
  const result = await sendOpRequest(
    "system.processes",
    {
      filter: cleanText(payload.filter, 120) || undefined,
      limit: clampInt(payload.limit, 1, 300, 60),
    },
    ["system.processes.result"],
  );
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

async function systemPorts() {
  const result = await sendOpRequest("system.ports", {}, ["system.ports.result"]);
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
}

function handleCancel(message) {
  const requestId = cleanText(message.requestId, 120);
  if (!requestId) return { ok: false, error: "Missing requestId" };
  const run = state.runs.get(requestId);
  if (run) run.cancelRequested = true;
  const sent = sendFrame({ type: "exec.cancel", requestId });
  if (sent) {
    if (run) {
      broadcast({ type: "run.updated", run: runSummary(run, false) }, [HUD_PORT, UI_PORT]);
      broadcastState(true);
    }
    return { ok: true, data: { requestId, cancelling: true } };
  }
  return { ok: false, error: "Not connected to the Arbiter service." };
}

function handleApprovalDecision(message) {
  const approvalId = cleanText(message.approvalId, 120);
  const decision = message.decision === "deny" ? "deny" : "approve";
  const scope = message.scope === "session" ? "session" : "once";
  if (!approvalId) return { ok: false, error: "Missing approvalId" };
  if (!sendFrame({ type: "approval.decision", approvalId, decision, scope, note: cleanText(message.note, 300) })) {
    return { ok: false, error: "Not connected to the Arbiter service." };
  }
  return { ok: true, data: { approvalId, decision, scope } };
}

function handleEmergency(message) {
  const engage = Boolean(message.engage);
  if (!sendFrame({ type: "emergency.stop", engage, reason: engage ? "User pressed emergency stop" : "User reset" })) {
    return { ok: false, error: "Not connected to the Arbiter service." };
  }
  return { ok: true, data: { engage } };
}

function handlePair(message, senderInfo) {
  const token = cleanText(message.token, 1024).trim();
  const port = clampInt(message.port, 1, 65535, 0);
  if (!token) return { ok: false, error: "A pairing token is required." };
  if (!port) return { ok: false, error: "A valid port is required (1-65535)." };

  // Pairing from a web page must come from the local control panel origin, on the
  // same port being paired. Manual pairing from our own extension pages is allowed.
  let senderUrl = null;
  try {
    if (senderInfo && senderInfo.kind === HUD_PORT && senderInfo.entry && senderInfo.entry.url) {
      senderUrl = new URL(senderInfo.entry.url);
    } else if (senderInfo && senderInfo.sender && senderInfo.sender.url) {
      senderUrl = new URL(senderInfo.sender.url);
    }
  } catch {
    senderUrl = null;
  }
  if (senderUrl && (senderUrl.protocol === "http:" || senderUrl.protocol === "https:")) {
    if (!["127.0.0.1", "localhost"].includes(senderUrl.hostname)) {
      return { ok: false, error: "Pairing must be initiated from the local control panel." };
    }
    const urlPort = senderUrl.port || (senderUrl.protocol === "https:" ? "443" : "80");
    if (String(port) !== urlPort) {
      return { ok: false, error: "Pairing port does not match the control panel origin." };
    }
  }

  state.pairedAt = now();
  state.authError = null;
  state.lastError = null;
  void api.storage.local.set({ pairedAt: state.pairedAt }).catch(() => {});
  return saveSettings({ token, port }).then(() => ({ ok: true, data: { paired: true, port } }));
}

/* ------------------------------------------------------------------ */
/* Runtime messages (pair content script + one-off callers)             */
/* ------------------------------------------------------------------ */

api.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== "object") return false;
  if (message.type === "pair") {
    return handleAction(message, { kind: "runtime", sender }).then((result) => result);
  }
  if (message.type === "state.get") {
    return ensureReady().then(() => ({ ok: true, data: { state: buildState() } }));
  }
  return false;
});

/* ------------------------------------------------------------------ */
/* Bootstrap                                                           */
/* ------------------------------------------------------------------ */

api.runtime.onConnect.addListener((port) => {
  if (port.name !== HUD_PORT && port.name !== UI_PORT) return;
  const sender = port.sender || {};
  // Only this extension's own content scripts and pages may talk to the
  // background. A chat-page port always carries the tab it came from.
  if (sender.id && sender.id !== api.runtime.id) return;
  if (port.name === HUD_PORT && !sender.tab) return;
  addPort(port);
  void ensureReady();
});

api.runtime.onStartup.addListener(() => {
  void ensureReady();
  ensureConnection();
});

api.runtime.onInstalled.addListener(() => {
  void ensureReady();
  ensureConnection();
});

void ensureReady();
