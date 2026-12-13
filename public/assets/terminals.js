import { h, toText, toNumber } from "./util.js";
import { icon } from "./icons.js";
import { formatBytes, formatDuration, formatRelative, runtimeLabel, shortId, statusTone } from "./format.js";
import { emptyState, toast } from "./ui.js";

const WINDOWS_RUNTIMES = [
  { value: "powershell", label: "Windows PowerShell" },
  { value: "pwsh", label: "PowerShell 7+" },
  { value: "cmd", label: "Command Prompt" },
  { value: "node", label: "Node.js REPL" },
  { value: "python", label: "Python REPL" },
];
const POSIX_RUNTIMES = [
  { value: "bash", label: "Bash" },
  { value: "pwsh", label: "PowerShell 7+" },
  { value: "node", label: "Node.js REPL" },
  { value: "python", label: "Python REPL" },
];

function connected(ctx) {
  return ctx.state.connection === "connected";
}

function runtimesFor(state) {
  const platform = state.server?.platform || state.boot?.platform || "win32";
  const candidates = platform === "win32" ? WINDOWS_RUNTIMES : POSIX_RUNTIMES;
  const capabilities = new Set(state.capabilities);
  const available = candidates.filter((runtime) => capabilities.has(runtime.value));
  return available.length ? available : candidates;
}

function sessionList(state) {
  const sessions = [...state.terminals.values()];
  const pending = sessions.filter((s) => !s.finished && s.status === "pending");
  const live = sessions.filter((s) => !s.finished && s.status !== "exited" && s.status !== "pending");
  const exited = sessions.filter((s) => s.finished || s.status === "exited");
  pending.sort((a, b) => toNumber(b.startedAt, 0) - toNumber(a.startedAt, 0));
  live.sort((a, b) => toNumber(b.startedAt, 0) - toNumber(a.startedAt, 0));
  exited.sort((a, b) => toNumber(b.endedAt, toNumber(b.startedAt, 0)) - toNumber(a.endedAt, toNumber(a.startedAt, 0)));
  return { pending, live, exited };
}

function statusBadgeClass(status) {
  const tone = statusTone(status);
  return `badge${tone ? ` badge-${tone}` : ""}`;
}

function terminalOutput(session) {
  return (session.chunks || []).map((chunk) => chunk.data).join("");
}

function terminalBytes(session) {
  return (session.chunks || []).reduce((total, chunk) => total + (chunk.data ? chunk.data.length : 0), 0);
}

export function renderTerminals(ctx) {
  const { state } = ctx;
  const { pending, live, exited } = sessionList(state);
  const form = state.terminalForm;
  const runtimes = runtimesFor(state);
  const selectedRuntime = runtimes.some((runtime) => runtime.value === form.runtime) ? form.runtime : runtimes[0].value;
  const canStart = connected(ctx) && !state.emergency.engaged;

  const intro = h("div", { class: "section-intro" },
    h("div", { class: "section-intro-copy" },
      h("h2", { text: live.length ? `${live.length} live ${live.length === 1 ? "terminal" : "terminals"}` : "Persistent terminals" }),
      h("p", { text: "Start a long-lived process — a dev server, watcher or REPL — and keep talking to it. Every terminal is approval-gated, path-guarded and killed by the emergency stop." }),
    ),
    h("div", { class: "toolbar" },
      h("button", {
        type: "button",
        class: "btn btn-sm btn-icon",
        "aria-label": "Refresh terminals",
        title: "Refresh terminals",
        disabled: !connected(ctx),
        onClick: () => ctx.refreshTerminals(),
      }, icon("refresh", { size: 14 })),
    ),
  );

  const startPanel = h("section", { class: "panel" },
    h("div", { class: "panel-head" },
      h("div", { class: "panel-head-copy" },
        h("h2", { class: "panel-title" }, "Start a terminal"),
        h("p", { class: "panel-subtitle" }, "Approval is required unless you allow this exact command for up to 12 hours. Restarting Arbiter clears that approval. Critical-risk commands stay blocked."),
      ),
    ),
    h("div", { class: "panel-body" },
      state.emergency.engaged
        ? h("div", { class: "notice is-warn", role: "alert" },
          icon("alert", { size: 14 }),
          h("div", null,
            h("strong", { text: "Emergency stop engaged. " }),
            h("span", { text: "Reset it before starting a terminal." }),
          ),
          h("button", { type: "button", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.resetEmergency() }, "Reset"),
        )
        : null,
      h("form", {
        class: "terminal-form",
        onSubmit: (event) => {
          event.preventDefault();
          if (!canStart) return;
          const live = ctx.state.terminalForm;
          const command = toText(live.command).trim();
          if (!command) {
            toast({ tone: "warning", title: "Command required", message: "Enter the command or program this terminal should run.", timeout: 5000 });
            return;
          }
          ctx.startTerminal({
            runtime: event.currentTarget.elements.runtime.value,
            command,
            cwd: toText(live.cwd).trim() || undefined,
            title: toText(live.title).trim() || undefined,
          });
        },
      },
        h("div", { class: "terminal-form-grid" },
          h("label", { class: "field" },
            h("span", { class: "field-label" }, "Runtime"),
            h("select", {
              class: "input",
              name: "runtime",
              value: selectedRuntime,
              disabled: !canStart,
              onChange: (event) => ctx.setTerminalForm({ runtime: event.target.value }),
            }, runtimes.map((runtime) => h("option", { value: runtime.value, selected: runtime.value === selectedRuntime, text: runtime.label }))),
          ),
          h("label", { class: "field field-grow" },
            h("span", { class: "field-label" }, "Command"),
            h("input", {
              class: "input input-mono",
              type: "text",
              value: form.command,
              placeholder: "npm run dev",
              spellcheck: "false",
              autocomplete: "off",
              disabled: !canStart,
              dataset: { focusKey: "terminal-command" },
              onInput: (event) => ctx.setTerminalForm({ command: event.target.value }, { quiet: true }),
            }),
          ),
          h("label", { class: "field" },
            h("span", { class: "field-label" }, "Label"),
            h("input", {
              class: "input",
              type: "text",
              value: form.title,
              placeholder: "Dev server",
              disabled: !canStart,
              onInput: (event) => ctx.setTerminalForm({ title: event.target.value }, { quiet: true }),
            }),
          ),
        ),
        h("div", { class: "terminal-form-grid terminal-form-grid-wide" },
          h("label", { class: "field field-grow" },
            h("span", { class: "field-label" }, "Working directory"),
            h("input", {
              class: "input input-mono",
              type: "text",
              value: form.cwd,
              placeholder: "Allowed root or project path (optional)",
              spellcheck: "false",
              autocomplete: "off",
              disabled: !canStart,
              onInput: (event) => ctx.setTerminalForm({ cwd: event.target.value }, { quiet: true }),
            }),
          ),
          h("button", { type: "submit", class: "btn btn-primary", disabled: !canStart }, icon("play", { size: 14 }), "Start terminal"),
        ),
      ),
      state.terminalError
        ? h("p", { class: "field-error", role: "alert", text: state.terminalError })
        : null,
    ),
  );

  const liveSection = live.length
    ? h("div", { class: "terminals-list" }, live.map((session) => renderTerminalCard(ctx, session)))
    : null;

  const pendingSection = pending.length
    ? h("div", { class: "terminals-list" }, pending.map((session) => renderTerminalCard(ctx, session)))
    : null;

  const exitedSection = exited.length
    ? h("section", { class: "panel" },
      h("div", { class: "panel-head" },
        h("div", { class: "panel-head-copy" },
          h("h2", { class: "panel-title" }, "Finished this session"),
          h("p", { class: "panel-subtitle" }, "Output stays visible until you reload or clear it. Audit entries are permanent."),
        ),
        h("div", { class: "panel-actions" },
          h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.clearExitedTerminals() }, icon("minus", { size: 12 }), "Clear finished"),
        ),
      ),
      h("div", { class: "panel-body flush" },
        h("div", { class: "terminals-list" }, exited.map((session) => renderTerminalCard(ctx, session, true))),
      ),
    )
    : null;

  return h("div", { class: "view-stack" },
    intro,
    startPanel,
    pendingSection,
    liveSection || (pending.length ? null : emptyState({
      iconName: "terminal",
      tone: "cyan",
      title: "Nothing running",
      message: "Start a terminal above, or ask the AI to run a long-lived process through the arbiter tool. Terminals appear here with live output and a stdin prompt.",
    })),
    exitedSection,
  );
}

function renderTerminalCard(ctx, session, compact = false) {
  const { state } = ctx;
  const sessionId = session.sessionId;
  const finished = Boolean(session.finished || session.status === "exited");
  const pending = !finished && session.status === "pending";
  const output = terminalOutput(session);
  const startedAt = toNumber(session.startedAt, Date.now());
  const endedAt = toNumber(session.endedAt);
  const elapsed = endedAt ? endedAt - startedAt : Date.now() - startedAt;
  const draft = state.terminalDraft.get(sessionId) || "";
  const connectedNow = connected(ctx);

  return h("article", { class: `terminal-card${finished ? " is-finished" : ""}`, dataset: { sessionId } },
    h("header", { class: "terminal-card-head" },
      h("div", { class: "terminal-card-title" },
        h("span", { class: "status-dot", dataset: { tone: finished ? (session.code === 0 ? "lime" : "muted") : pending ? "amber" : "cyan" }, "aria-hidden": "true" }),
        h("div", null,
          h("h3", { text: toText(session.title, session.command || "Terminal") }),
          h("p", { class: "terminal-card-sub", text: session.command }),
        ),
      ),
      h("div", { class: "terminal-card-badges" },
        h("span", { class: statusBadgeClass(session.status), text: finished ? (session.cancelled ? "stopped" : "exited") : pending ? "awaiting approval" : "live" }),
        session.runtime ? h("span", { class: "badge badge-muted", text: runtimeLabel(session.runtime) }) : null,
        session.risk ? h("span", { class: `badge badge-${session.risk === "critical" || session.risk === "high" ? "danger" : session.risk === "medium" ? "amber" : "muted"}`, text: `${session.risk} risk` }) : null,
      ),
    ),
    h("div", { class: "terminal-meta" },
      session.cwd ? h("span", null, icon("folder", { size: 11 }), h("code", { text: session.cwd })) : null,
      session.pid ? h("span", null, "PID ", h("code", { text: String(session.pid) })) : null,
      h("span", null, "ID ", h("code", { text: shortId(sessionId, 12) })),
      h("span", { dataset: finished ? undefined : { elapsed: "terminal", start: startedAt }, text: formatDuration(elapsed) }),
      h("span", { text: formatBytes(terminalBytes(session)) }),
      session.truncated ? h("span", { class: "is-warn", text: "output truncated" }) : null,
    ),
    h("div", { class: "terminal" },
      h("div", { class: "terminal-bar" },
        h("span", { class: "terminal-label" },
          h("span", { class: "status-dot", dataset: { tone: finished ? "muted" : pending ? "amber" : "cyan" } }),
          finished ? "FINAL OUTPUT" : pending ? "PENDING APPROVAL" : "LIVE OUTPUT",
        ),
        h("div", { class: "terminal-actions" },
          pending
            ? h("button", { type: "button", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.navigate("approvals") }, icon("shield", { size: 11 }), "Review approval")
            : [
              h("button", {
                type: "button",
                class: "btn btn-sm",
                disabled: !output,
                title: "Copy output",
                onClick: () => ctx.copy(output, "Terminal output copied"),
              }, icon("copy", { size: 11 }), "Copy"),
              finished
                ? h("button", { type: "button", class: "btn btn-sm", title: "Remove from this view", onClick: () => ctx.dismissTerminal(sessionId) }, icon("minus", { size: 11 }), "Dismiss")
                : h("button", {
                  type: "button",
                  class: "btn btn-sm btn-danger-ghost",
                  disabled: !connectedNow,
                  title: "Stop this terminal and its process tree",
                  onClick: () => ctx.stopTerminal(sessionId),
                }, icon("stop", { size: 11 }), "Stop"),
            ],
        ),
      ),
      h("pre", {
        class: `terminal-pre${output ? "" : " is-empty"}`,
        dataset: { terminalOutput: sessionId, focusKey: `terminal-output-${sessionId}` },
        tabindex: "0",
        role: "group",
        "aria-label": `Output for ${toText(session.title, "terminal")}`,
        text: output || (pending ? "Waiting for approval…" : finished ? "(no output)" : "Waiting for output…"),
      }),
    ),
    finished || pending ? null : h("form", {
      class: "terminal-stdin",
      onSubmit: (event) => {
        event.preventDefault();
        const value = (state.terminalDraft.get(sessionId) || "").toString();
        if (!value) return;
        ctx.terminalWrite(sessionId, value);
        ctx.setTerminalDraft(sessionId, "");
      },
    },
      h("span", { class: "terminal-prompt", "aria-hidden": "true" }, "›"),
      h("input", {
        class: "input input-mono terminal-stdin-input",
        type: "text",
        value: draft,
        placeholder: "Type input and press Enter (Ctrl+C sends an interrupt)",
        autocomplete: "off",
        spellcheck: "false",
        dataset: { focusKey: `terminal-stdin-${sessionId}` },
        "aria-label": `Send input to ${toText(session.title, "terminal")}`,
        disabled: !connectedNow,
        onInput: (event) => ctx.setTerminalDraft(sessionId, event.target.value, { quiet: true }),
        onKeyDown: (event) => {
          if (event.key === "c" && event.ctrlKey) {
            event.preventDefault();
            ctx.terminalWrite(sessionId, "\u0003", { raw: true });
            ctx.setTerminalDraft(sessionId, "");
          }
        },
      }),
      h("button", { type: "submit", class: "btn btn-sm", disabled: !connectedNow }, "Send"),
    ),
    compact && finished
      ? h("p", { class: "terminal-exit-note", text: `${session.cancelled ? "Stopped" : "Exited"}${session.code !== null && session.code !== undefined ? ` with code ${session.code}` : ""} · ${formatRelative(session.endedAt || Date.now())}` })
      : null,
  );
}

export function normalizeTerminalSession(msg) {
  return {
    sessionId: toText(msg.sessionId),
    requestId: toText(msg.requestId) || null,
    title: toText(msg.title, "Terminal"),
    command: toText(msg.command),
    runtime: toText(msg.runtime, "powershell"),
    cwd: toText(msg.cwd),
    pid: msg.pid ?? null,
    risk: (msg.risk && typeof msg.risk === "object" ? toText(msg.risk.level) : toText(msg.risk)) || null,
    status: toText(msg.status, "running"),
    startedAt: toNumber(msg.startedAt, Date.now()),
    lastActivityAt: toNumber(msg.lastActivityAt, Date.now()),
    outputBytes: toNumber(msg.outputBytes, 0),
    truncated: Boolean(msg.truncated),
    chunks: [],
    finished: false,
    code: null,
    signal: null,
  };
}
