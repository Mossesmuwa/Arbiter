import { h, toText, toNumber, asArray, truncateMiddle } from "./util.js";
import { icon } from "./icons.js";
import {
  basename,
  defaultApprovalTitle,
  exitLabel,
  formatBytes,
  formatCountdown,
  formatDuration,
  formatRelative,
  formatTime,
  isSamePath,
  kindLabel,
  normalizePathKey,
  normalizeRisk,
  pathSegments,
  riskLabel,
  riskTone,
  runtimeLabel,
  shortId,
  shortPath,
  statusTone,
  titleCase,
} from "./format.js";
import { emptyState, notice, copyText } from "./ui.js";

/* ---------- Shared view pieces ---------- */

function badge(text, tone = "", extraClass = "") {
  return h("span", { class: `badge${tone ? ` badge-${tone}` : ""}${extraClass ? ` ${extraClass}` : ""}` }, toText(text));
}

function riskBadge(risk) {
  const normalized = normalizeRisk(risk);
  return badge(`${riskLabel(normalized.level)} risk`, riskTone(normalized.level));
}

function decisionBadge(decision, scope = "") {
  const value = toText(decision, "unknown").toLowerCase();
  const tone = value === "approve" || value === "approved" ? "lime" : value === "deny" || value === "denied" ? "danger" : value === "auto" ? "cyan" : "muted";
  const label = value === "approve" ? "approved" : value === "deny" ? "denied" : value;
  return badge(scope && value === "approve" ? `${label} · ${scope}` : label, tone);
}

function statusBadge(status) {
  const value = toText(status, "unknown").toLowerCase();
  const labelMap = {
    pending: "Pending approval",
    approved: "Approved",
    running: "Running",
    done: "Complete",
    error: "Error",
    denied: "Denied",
    cancelled: "Cancelled",
    timedout: "Timed out",
  };
  const tone = statusTone(value);
  return h("span", { class: `badge badge-${tone}` },
    h("span", { class: "status-dot", "aria-hidden": "true" }),
    labelMap[value] || titleCase(value),
  );
}

function panel({ title = "", subtitle = "", actions = null, body, className = "", flush = false } = {}) {
  return h("section", { class: `panel${className ? ` ${className}` : ""}` },
    title || actions
      ? h("div", { class: "panel-head" },
          h("div", { class: "panel-head-copy" },
            title ? h("h2", { class: "panel-title", text: toText(title) }) : null,
            subtitle ? h("p", { class: "panel-subtitle", text: toText(subtitle) }) : null,
          ),
          actions ? h("div", { class: "panel-actions" }, actions) : null,
        )
      : null,
    h("div", { class: `panel-body${flush ? " flush" : ""}` }, body),
  );
}

function sectionIntro(title, description, actions = null) {
  // The page title lives in the top bar; this is the page's standing note.
  return h("div", { class: "section-intro" },
    h("div", { class: "section-intro-copy" },
      description ? h("p", { class: "section-lead", text: toText(description), title: toText(title) }) : null,
    ),
    actions ? h("div", { class: "toolbar" }, actions) : null,
  );
}

function metaField(label, value, { wrap = false, mono = true } = {}) {
  return h("div", { class: "meta-field" },
    h("span", { class: "meta-label", text: toText(label) }),
    h("span", { class: `meta-value${wrap ? " is-wrap" : ""}`, text: toText(value, "—"), title: mono ? toText(value) : undefined }),
  );
}

function connected(ctx) {
  return ctx.state.connection === "connected";
}

function approveDisabled(ctx, approval) {
  if (!connected(ctx) || ctx.state.emergency.engaged || approval.pendingDecision) return true;
  const expiresAt = toNumber(approval.expiresAt);
  return Boolean(expiresAt && Date.now() > expiresAt);
}

function runningRuns(state) {
  return Array.from(state.runs.values()).filter((run) => run.status === "running");
}

function sortedRuns(state) {
  const order = { running: 0, pending: 1, approved: 1, error: 2, denied: 2, done: 3, cancelled: 3 };
  return Array.from(state.runs.values()).sort((a, b) => {
    const diff = (order[a.status] ?? 4) - (order[b.status] ?? 4);
    if (diff !== 0) return diff;
    return (toNumber(b.startedAt, toNumber(b.createdAt, 0)) || 0) - (toNumber(a.startedAt, toNumber(a.createdAt, 0)) || 0);
  });
}

function lastCompleted(state) {
  return Array.from(state.runs.values())
    .filter((run) => ["done", "error", "denied", "cancelled"].includes(run.status))
    .sort((a, b) => (toNumber(b.endedAt, toNumber(b.finishedAt, 0)) || 0) - (toNumber(a.endedAt, toNumber(a.finishedAt, 0)) || 0))[0] || null;
}

function activityText(entry) {
  if (entry.text) return entry.text;
  if (entry.command) return entry.command;
  if (entry.path) return entry.path;
  if (entry.title) return entry.title;
  return kindLabel(entry.kind);
}

function activityTone(entry) {
  if (entry.tone) return entry.tone;
  const status = toText(entry.status || entry.decision).toLowerCase();
  if (["error", "denied", "deny", "failed"].includes(status)) return "danger";
  if (["running", "approved", "auto"].includes(status)) return "cyan";
  if (["approve", "done", "complete", "success"].includes(status)) return "lime";
  if (["pending", "approval"].includes(status)) return "amber";
  return "muted";
}

function activityIcon(entry) {
  const kind = toText(entry.kind);
  if (kind.startsWith("file_") || kind === "fs") return "folder";
  if (kind === "emergency") return "stop";
  if (kind === "config" || kind === "startup") return "settings";
  if (kind === "project") return "folderOpen";
  return "terminal";
}

function recentActivity(state, limit = 7) {
  const combined = [...asArray(state.recent), ...asArray(state.activity)];
  const seen = new Set();
  const deduped = combined.filter((entry) => {
    const key = entry.id || `${entry.ts}:${entry.kind}:${entry.text || entry.command || entry.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return deduped
    .sort((a, b) => (toNumber(b.ts, 0) || 0) - (toNumber(a.ts, 0) || 0))
    .slice(0, limit);
}

function historyEntries(state) {
  return asArray(state.history.entries).map((entry) => {
    const risk = normalizeRisk(entry.risk || entry.riskLevel);
    return {
      ...entry,
      risk,
      decision: toText(entry.decision || entry.result || (entry.approved === true ? "approve" : entry.approved === false ? "deny" : "")).toLowerCase(),
      kind: toText(entry.kind || entry.type, "exec"),
    };
  });
}

function entryDetail(entry) {
  return entry.command || entry.path || entry.targetPath || entry.title || entry.message || kindLabel(entry.kind);
}

function isPathWithin(path, root, platform) {
  const a = normalizePathKey(path, platform);
  const b = normalizePathKey(root, platform);
  if (!a || !b) return false;
  if (a === b) return true;
  const separator = platform === "win32" ? "\\" : "/";
  const prefix = platform !== "win32" && b === "/" ? "/" : `${b}${separator}`;
  return a.startsWith(prefix);
}

/* ---------- Overview ---------- */

export function renderOverview(ctx) {
  const { state } = ctx;
  const connectedNow = connected(ctx);
  const pending = state.approvals.size;
  const running = runningRuns(state).length;
  const last = lastCompleted(state);
  const serviceTone = connectedNow ? "lime" : state.connection === "reconnecting" ? "amber" : "danger";
  const serviceLabel = connectedNow ? "Online" : state.connection === "reconnecting" ? "Reconnecting" : "Offline";

  const stats = h("section", { class: "stat-grid", "aria-label": "Service status" },
    h("article", { class: "stat-card", dataset: { tone: serviceTone } },
      h("div", { class: "stat-head" },
        h("span", { class: "stat-label", text: "Service" }),
        h("span", { class: "stat-icon", "aria-hidden": "true" }, icon("server", { size: 15 })),
      ),
      h("div", { class: `stat-value is-text${connectedNow ? " is-good" : state.connection === "reconnecting" ? "" : " is-bad"}` }, serviceLabel),
      h("div", { class: "stat-foot" },
        h("span", { class: "status-dot", dataset: { tone: serviceTone } }),
        h("strong", { text: `127.0.0.1:${state.boot?.port ?? state.server?.port ?? "—"}` }),
        state.latency !== null ? ` · ${state.latency} ms` : "",
      ),
    ),
    h("article", { class: "stat-card", dataset: { tone: pending ? "amber" : "cyan" } },
      h("div", { class: "stat-head" },
        h("span", { class: "stat-label", text: "Pending approvals" }),
        h("span", { class: "stat-icon", "aria-hidden": "true" }, icon("shield", { size: 15 })),
      ),
      h("div", { class: "stat-value" }, String(pending), h("small", { text: pending === 1 ? "request" : "requests" })),
      h("div", { class: "stat-foot" },
        h("span", { class: "status-dot", dataset: { tone: pending ? "amber" : "lime" } }),
        pending ? "Waiting for your decision" : "Nothing waiting",
      ),
    ),
    h("article", { class: "stat-card", dataset: { tone: running ? "cyan" : "lime" } },
      h("div", { class: "stat-head" },
        h("span", { class: "stat-label", text: "Running" }),
        h("span", { class: "stat-icon", "aria-hidden": "true" }, icon("terminal", { size: 15 })),
      ),
      h("div", { class: "stat-value" }, String(running), h("small", { text: running === 1 ? "process" : "processes" })),
      h("div", { class: "stat-foot" },
        h("span", { class: "status-dot", dataset: { tone: running ? "cyan" : "lime" } }),
        running ? "Process tree active" : "Idle",
      ),
    ),
    h("article", { class: "stat-card", dataset: { tone: last ? (last.code === 0 && !last.cancelled && !last.timedOut ? "lime" : "danger") : "cyan" } },
      h("div", { class: "stat-head" },
        h("span", { class: "stat-label", text: "Last exit" }),
        h("span", { class: "stat-icon", "aria-hidden": "true" }, icon(last && (last.code !== 0 || last.cancelled || last.timedOut) ? "alert" : "checkCircle", { size: 15 })),
      ),
      h("div", { class: `stat-value${last ? (last.code === 0 && !last.cancelled && !last.timedOut ? " is-good" : " is-bad") : ""}`, text: last ? exitLabel(last.code, last.signal) : "—" }),
      h("div", { class: "stat-foot" },
        last
          ? `${formatDuration(last.durationMs)} · ${formatRelative(last.endedAt || last.finishedAt || last.startedAt)}`
          : "No commands this session",
      ),
    ),
  );

  const activity = recentActivity(state, 7);
  const activityList = activity.length
    ? h("div", { class: "activity-list" }, activity.map((entry) => {
        const text = activityText(entry);
        return h("div", { class: "activity-item" },
          h("span", { class: "activity-icon", dataset: { tone: activityTone(entry) }, "aria-hidden": "true" }, icon(activityIcon(entry), { size: 14 })),
          h("div", { class: "activity-copy" },
            h("div", { class: "activity-title", text: toText(text), title: toText(text) }),
            h("div", { class: "activity-meta" },
              h("span", { text: kindLabel(entry.kind) }),
              h("span", { class: "dot-sep", "aria-hidden": "true" }),
              h("span", { text: entry.status ? titleCase(entry.status) : entry.decision ? titleCase(entry.decision) : "Activity" }),
              entry.risk?.level ? h("span", { class: "dot-sep", "aria-hidden": "true" }) : null,
              entry.risk?.level ? h("span", { text: `${riskLabel(entry.risk.level)} risk` }) : null,
            ),
          ),
          h("span", { class: "activity-time", text: formatTime(entry.ts) }),
        );
      }))
    : emptyState({
        iconName: "activity",
        title: "No activity yet",
        message: "Approvals, commands, and file operations will appear here as they happen.",
        actions: [{ label: "View history", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.navigate("history") }],
      });

  const activityPanel = panel({
    title: "Recent activity",
    subtitle: "Newest events from this service session",
    actions: h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.navigate("history") }, "View history", icon("arrowRight", { size: 12 })),
    body: activityList,
    flush: Boolean(activity.length),
  });

  const priorityApprovals = Array.from(state.approvals.values()).sort((a, b) => {
    const riskOrder = { critical: 0, high: 1, medium: 2, low: 3, unknown: 4 };
    const riskDiff = (riskOrder[a.risk?.level] ?? 4) - (riskOrder[b.risk?.level] ?? 4);
    if (riskDiff !== 0) return riskDiff;
    return (toNumber(a.createdAt, 0) || 0) - (toNumber(b.createdAt, 0) || 0);
  });
  const priorityQueue = priorityApprovals.length
    ? h("section", { class: "overview-queue", "aria-labelledby": "overview-queue-title" },
        h("div", { class: "overview-queue-head" },
          h("div", null,
            h("span", { class: "queue-kicker" }, icon("shield", { size: 13 }), "NEEDS YOUR DECISION"),
            h("h2", { id: "overview-queue-title", text: `${priorityApprovals.length} ${priorityApprovals.length === 1 ? "request" : "requests"} waiting` }),
            h("p", { text: "Check the command and risk before it runs." }),
          ),
          priorityApprovals.length > 2
            ? h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.navigate("approvals") }, "View all", icon("arrowRight", { size: 12 }))
            : null,
        ),
        h("div", { class: "approval-grid overview-approval-grid" }, priorityApprovals.slice(0, 2).map((approval) => renderApprovalCard(ctx, approval))),
      )
    : null;

  const firstRun = Boolean(
    state.history.loaded &&
    !state.history.error &&
    state.history.entries.length === 0 &&
    state.approvals.size === 0 &&
    state.runs.size === 0,
  );
  const hasWorkspace = state.config.allowedRoots.length > 0 || state.config.projects.length > 0;
  const setupPanel = h("section", { class: "setup-panel", "aria-labelledby": "setup-title" },
    h("div", { class: "setup-heading" },
      h("span", { class: "setup-kicker" }, icon("terminal", { size: 14 }), "FIRST TIME HERE"),
      h("h2", { id: "setup-title", text: hasWorkspace ? "Get your first command running" : "Choose a project for Arbiter" }),
      h("p", { text: hasWorkspace
        ? "Pair the browser extension with this service, then review each proposed command here."
        : "Fresh installs start with no file access. Add one project folder before using files or running commands." }),
    ),
    h("ol", { class: "setup-steps" },
      h("li", null,
        h("span", { class: "setup-step-number", "aria-hidden": "true", text: "01" }),
        h("div", null,
          h("strong", { text: hasWorkspace ? "Pair the extension" : "Add a project folder" }),
          h("p", { text: hasWorkspace
            ? "Install and pin Arbiter, then pair it with this service."
            : "Enter the folder path in Settings. Other files stay out of reach." }),
        ),
      ),
      h("li", null,
        h("span", { class: "setup-step-number", "aria-hidden": "true", text: "02" }),
        h("div", null,
          h("strong", { text: hasWorkspace ? "Turn it on for your chat" : "Pair and enable the extension" }),
          h("p", { text: hasWorkspace
            ? "Use the toolbar switch, then open or reload your AI chat."
            : "Pair it with this service, then use the toolbar switch only when you need it." }),
        ),
      ),
      h("li", null,
        h("span", { class: "setup-step-number", "aria-hidden": "true", text: "03" }),
        h("div", null,
          h("strong", { text: "Stay in control" }),
          h("p", { text: "Turn on Agent mode in the chat HUD. Ask mode keeps every command behind your approval." }),
        ),
      ),
    ),
    h("div", { class: "setup-footer" },
      h("div", { class: "setup-safety" },
        icon("shield", { size: 15 }),
        h("span", { text: "Nothing runs until you approve it in Ask mode." }),
      ),
      h("div", { class: "setup-actions" },
        h("button", {
          type: "button",
          class: "btn btn-primary",
          onClick: () => hasWorkspace ? ctx.pairExtension() : ctx.navigate("settings"),
        }, icon(hasWorkspace ? "link" : "folderOpen", { size: 14 }), hasWorkspace ? "Pair extension" : "Add project folder"),
        h("button", {
          type: "button",
          class: "btn",
          onClick: () => hasWorkspace ? ctx.openGuide() : ctx.pairExtension(),
        }, hasWorkspace ? "Install & setup guide" : "Pair extension"),
      ),
    ),
    !hasWorkspace
      ? h("div", { class: "setup-optional" },
          h("span", { class: "setup-optional-copy" }, "Until you add a folder, file tools and command working directories stay unavailable."),
        )
      : null,
  );

  const quickActions = h("div", { class: "quick-actions" },
    h("a", { class: "quick-action", href: "https://abliterator.ai/", target: "_blank", rel: "noopener noreferrer" },
      h("span", { class: "quick-icon", "aria-hidden": "true" }, icon("external", { size: 15 })),
      h("span", { class: "quick-copy" },
        h("span", { class: "quick-title", text: "Open Abliterator.ai" }),
        h("span", { class: "quick-sub", text: "Launch the AI chat workspace" }),
      ),
      h("span", { class: "quick-chevron", "aria-hidden": "true" }, icon("arrowUpRight", { size: 14 })),
    ),
    h("button", { type: "button", class: "quick-action", onClick: () => ctx.copyToken() },
      h("span", { class: "quick-icon", "aria-hidden": "true" }, icon("copy", { size: 15 })),
      h("span", { class: "quick-copy" },
        h("span", { class: "quick-title", text: "Copy pairing token" }),
        h("span", { class: "quick-sub", text: "For your browser extension" }),
      ),
      h("span", { class: "quick-chevron", "aria-hidden": "true" }, icon("chevronRight", { size: 14 })),
    ),
    h("button", {
      type: "button",
      class: "quick-action",
      dataset: { accent: "lime" },
      disabled: !connectedNow || state.emergency.engaged || !hasWorkspace,
      title: hasWorkspace ? "Run a harmless test command" : "Choose an allowed project folder first",
      onClick: () => ctx.runTest(),
    },
      h("span", { class: "quick-icon", "aria-hidden": "true" }, icon("play", { size: 15 })),
      h("span", { class: "quick-copy" },
        h("span", { class: "quick-title", text: "Run test command" }),
        h("span", { class: "quick-sub", text: hasWorkspace ? "Verify local execution end to end" : "Choose an allowed project folder first" }),
      ),
      h("span", { class: "quick-chevron", "aria-hidden": "true" }, icon("chevronRight", { size: 14 })),
    ),
    h("button", { type: "button", class: "quick-action", onClick: () => ctx.openGuide() },
      h("span", { class: "quick-icon", "aria-hidden": "true" }, icon("download", { size: 15 })),
      h("span", { class: "quick-copy" },
        h("span", { class: "quick-title", text: "Extension guide" }),
        h("span", { class: "quick-sub", text: "Install and pair the extension" }),
      ),
      h("span", { class: "quick-chevron", "aria-hidden": "true" }, icon("chevronRight", { size: 14 })),
    ),
  );

  const quickPanel = panel({ title: "Quick actions", subtitle: "Common operator tasks", body: quickActions, flush: true });

  const safety = h("section", { class: "safety-note" },
    h("span", { class: "safety-icon", "aria-hidden": "true" }, icon("shield", { size: 17 })),
    h("div", { class: "safety-copy" },
      h("strong", { text: "Local-only execution, human approval by default" }),
      h("p", null,
        "Arbiter binds to 127.0.0.1. Commands and mutating file operations wait for your explicit approval unless a read-only command is auto-approved. Press ",
        h("kbd", { text: "Ctrl" }), " + ", h("kbd", { text: "Shift" }), " + ", h("kbd", { text: "E" }),
        " to stop every process immediately.",
      ),
    ),
    h("div", { class: "safety-actions" },
      h("button", { type: "button", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.openShortcutHelp() }, "Safety & shortcuts"),
    ),
  );

  if (firstRun) {
    return h("div", { class: "view-stack overview-first-run" }, setupPanel);
  }

  return h("div", { class: "view-stack" },
    priorityQueue,
    stats,
    h("div", { class: "overview-grid" }, activityPanel, h("div", { class: "overview-side" }, quickPanel)),
    safety,
  );
}

/* ---------- Approvals ---------- */

export function renderApprovals(ctx) {
  const { state } = ctx;
  const approvals = Array.from(state.approvals.values()).sort((a, b) => {
    const riskOrder = { critical: 0, high: 1, medium: 2, low: 3, unknown: 4 };
    const riskDiff = (riskOrder[a.risk?.level] ?? 4) - (riskOrder[b.risk?.level] ?? 4);
    if (riskDiff !== 0) return riskDiff;
    return (toNumber(a.createdAt, 0) || 0) - (toNumber(b.createdAt, 0) || 0);
  });

  const intro = sectionIntro(
    approvals.length ? `${approvals.length} pending ${approvals.length === 1 ? "approval" : "approvals"}` : "Approvals",
    "Review the exact command or path, the requester, and the risk assessment before allowing work.",
    h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.refreshApprovals(), disabled: !connected(ctx) }, icon("refresh", { size: 13 }), "Refresh"),
  );

  if (!approvals.length) {
    return h("div", { class: "view-stack" },
      intro,
      panel({
        body: emptyState({
          iconName: "shield",
          tone: "lime",
          title: state.emergency.engaged ? "Approvals paused by emergency stop" : "No approvals waiting",
          message: state.emergency.engaged
            ? "Reset the emergency stop before new work can be approved. Queued approvals were rejected by the service."
            : "When the extension or MCP asks to run a command or change a file, it will appear here with its risk score and expiry.",
          actions: state.emergency.engaged
            ? [{ label: "Reset emergency stop", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.resetEmergency() }]
            : [{ label: "View runs", class: "btn btn-sm", onClick: () => ctx.navigate("runs") }],
        }),
      }),
    );
  }

  const cards = approvals.map((approval) => renderApprovalCard(ctx, approval));

  return h("div", { class: "view-stack" },
    intro,
    h("div", { class: "approval-grid" }, cards),
  );
}

function renderApprovalCard(ctx, approval) {
  const risk = normalizeRisk(approval.risk);
  const disabled = approveDisabled(ctx, approval);
  const expiresAt = toNumber(approval.expiresAt);
  const expired = Boolean(expiresAt && Date.now() > expiresAt);
  const isExec = approval.kind === "exec" || (!approval.kind?.startsWith("file_") && approval.command);
  const targetText = isExec
    ? toText(approval.command, "(empty command)")
    : approval.kind === "file_move"
      ? `${toText(approval.path, "?")}\n→ ${toText(approval.targetPath, "?")}`
      : toText(approval.path || approval.targetPath, "(no path provided)");
  const source = approval.source && typeof approval.source === "object" ? approval.source : {};
  const site = toText(source.site, "Local / MCP");
  const created = toNumber(approval.createdAt);

  const expiryText = expired
    ? "Expired"
    : expiresAt
      ? `Expires in ${formatCountdown(expiresAt - Date.now())}`
      : "No expiry";

  return h("article", {
    class: `approval-card${expired ? " is-expired" : ""}`,
    dataset: { risk: risk.level, approvalId: approval.approvalId },
    "aria-labelledby": `approval-title-${safeId(approval.approvalId)}`,
  },
    h("div", { class: "approval-head" },
      h("div", { class: "approval-heading" },
        h("div", { class: "approval-badges" },
          riskBadge(risk),
          badge(kindLabel(approval.kind), "muted"),
          risk.readOnly ? badge("Read-only", "cyan") : null,
        ),
        h("h2", { class: "approval-title", id: `approval-title-${safeId(approval.approvalId)}`, text: toText(approval.title || defaultApprovalTitle(approval.kind)) }),
      ),
      h("span", { class: "approval-time", text: created ? formatRelative(created) : "just now", title: created ? formatTime(created, { date: true }) : "" }),
    ),
    h("div", { class: "approval-body" },
      h("div", { class: "cmd-wrap" },
        h("pre", { class: "cmd-block", text: targetText }),
        h("button", {
          type: "button",
          class: "cmd-copy",
          title: "Copy to clipboard",
          "aria-label": isExec ? "Copy command" : "Copy path",
          onClick: (event) => {
            const button = event.currentTarget;
            copyText(targetText, { label: isExec ? "Command copied" : "Path copied" });
            button.classList.add("is-done");
            setTimeout(() => button.classList.remove("is-done"), 1200);
          },
        }, icon("copy", { size: 13 })),
      ),
      isExec && approval.runtime ? h("div", { class: "approval-badges" }, h("span", { class: "chip chip-cyan", text: runtimeLabel(approval.runtime) })) : null,
      h("div", { class: "approval-meta" },
        isExec ? metaField("Working directory", toText(approval.cwd, "Default root")) : null,
        metaField("Requester", site),
        approval.reason ? metaField("Reason", toText(approval.reason), { wrap: true, mono: false }) : null,
        approval.bytes !== null && approval.bytes !== undefined ? metaField("Bytes", formatBytes(approval.bytes)) : null,
        approval.targetPath && approval.kind !== "file_move" ? metaField("Target", toText(approval.targetPath)) : null,
        approval.approvalId ? metaField("Approval ID", shortId(approval.approvalId, 14)) : null,
      ),
      risk.reasons.length
        ? h("div", { class: "risk-reasons", "aria-label": "Risk reasons" }, risk.reasons.map((reason) => h("span", { class: "risk-reason", text: reason })))
        : null,
    ),
    h("div", { class: "approval-actions" },
      h("button", {
        type: "button",
        class: "btn btn-sm btn-danger-ghost deny-btn",
        disabled,
        onClick: () => ctx.approve(approval.approvalId, "deny", "once"),
      }, icon("x", { size: 12 }), "Deny"),
      h("span", { class: `approval-expiry${expired ? " is-expired" : expiresAt && expiresAt - Date.now() < 30000 ? " is-urgent" : ""}` },
        icon("clock", { size: 12 }),
        h("span", { dataset: { countdown: "approval", expires: expiresAt || "" }, text: expiryText }),
      ),
      h("button", {
        type: "button",
        class: "btn btn-sm btn-lime-ghost",
        disabled,
        title: "Approve this exact command or path for up to 12 hours; restarting Arbiter clears it",
        onClick: () => ctx.approve(approval.approvalId, "approve", "session"),
      }, icon("check", { size: 12 }), "For 12h"),
      h("button", {
        type: "button",
        class: "btn btn-sm btn-primary",
        disabled,
        onClick: () => ctx.approve(approval.approvalId, "approve", "once"),
      }, icon("check", { size: 12 }), "Approve once"),
    ),
  );
}

function safeId(value) {
  return toText(value).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "item";
}

/* ---------- Runs ---------- */

function runPlaceholder(run) {
  if (run.output) return "";
  if (run.status === "pending") return "Waiting for approval before execution…";
  if (run.status === "approved") return "Approved. Waiting for the process to start…";
  if (run.status === "running") return "Waiting for the first output…";
  if (run.status === "denied") return run.message ? `Denied: ${run.message}` : "Request denied.";
  if (run.status === "error") return run.message ? `Execution error: ${run.message}` : "The process could not be started.";
  if (run.cancelled) return "Cancelled. The process tree was stopped.";
  if (run.timedOut) return "Timed out. The process tree was stopped.";
  if (run.status === "done") return run.truncated ? "Output truncated by the service (2 MB cap)." : "Completed with no output.";
  return "No output.";
}

export function renderRuns(ctx) {
  const { state } = ctx;
  const runs = sortedRuns(state);
  const active = runs.filter((run) => run.status === "running").length;

  const autoScrollLabel = h("label", { class: "autoscroll-toggle", title: "Follow new output automatically" },
    h("input", {
      type: "checkbox",
      checked: state.runsAutoScroll,
      onChange: (event) => ctx.setRunsAutoScroll(event.target.checked),
    }),
    "Auto-scroll",
  );

  const intro = sectionIntro(
    active ? `${active} ${active === 1 ? "command" : "commands"} running` : "Execution session",
    "Live output streams here. Completed runs stay visible until you reload the panel.",
    h("div", { class: "toolbar" },
      autoScrollLabel,
      h("button", { type: "button", class: "btn btn-sm", disabled: !connected(ctx) || state.emergency.engaged, onClick: () => ctx.runTest() }, icon("play", { size: 13 }), "Test command"),
      h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": "Refresh runs", title: "Refresh runs", disabled: !connected(ctx), onClick: () => ctx.refreshRuns() }, icon("refresh", { size: 14 })),
    ),
  );

  if (!runs.length) {
    return h("div", { class: "view-stack" },
      intro,
      panel({
        body: emptyState({
          iconName: "terminal",
          tone: "cyan",
          title: state.emergency.engaged ? "Execution halted" : "No runs this session",
          message: state.emergency.engaged
            ? "The emergency stop blocked new work. Reset it before starting a command."
            : "Run a test command from here, or ask the AI to run something through the extension. Approvals and live output will appear in this view.",
          actions: state.emergency.engaged
            ? [{ label: "Reset emergency stop", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.resetEmergency() }]
            : [{ label: "Run test command", class: "btn btn-sm btn-primary", icon: "play", disabled: !connected(ctx), title: connected(ctx) ? "" : "Reconnect to Arbiter before running a command.", onClick: () => ctx.runTest() }],
        }),
      }),
    );
  }

  return h("div", { class: "view-stack" }, intro, h("div", { class: "runs-list" }, runs.map((run) => renderRunCard(ctx, run))));
}

function renderRunCard(ctx, run) {
  const requestId = toText(run.requestId || run.id);
  const status = toText(run.status, "pending");
  const output = toText(run.output);
  const placeholder = runPlaceholder(run);
  const isLive = status === "running";
  const canCancel = status === "running";
  const startedAt = toNumber(run.startedAt, toNumber(run.createdAt));
  const endedAt = toNumber(run.endedAt, toNumber(run.finishedAt));
  const elapsed = run.durationMs !== null && run.durationMs !== undefined
    ? formatDuration(run.durationMs)
    : startedAt
      ? formatDuration((endedAt || Date.now()) - startedAt)
      : "—";
  const exitTone = run.cancelled || run.timedOut ? "is-warn" : run.code === 0 ? "is-good" : run.code === null || run.code === undefined ? "" : "is-bad";
  const bytesLabel = run.stdoutBytes || run.stderrBytes
    ? `${formatBytes(run.stdoutBytes || 0)} out · ${formatBytes(run.stderrBytes || 0)} err`
    : "0 B";

  return h("article", { class: "run-card", dataset: { status, requestId } },
    h("div", { class: "run-head" },
      h("div", { class: "run-heading" },
        h("div", { class: "run-badges" },
          statusBadge(status),
          run.runtime ? badge(runtimeLabel(run.runtime), "muted") : null,
          run.truncated ? badge("Truncated", "amber") : null,
          run.timedOut ? badge("Timed out", "amber") : null,
          run.cancelled ? badge("Cancelled", "amber") : null,
        ),
        h("h2", { class: "run-title", text: toText(run.command, "(command not available)") }),
      ),
      h("div", { class: "run-side" },
        h("span", { class: "run-elapsed", dataset: isLive ? { elapsed: "run", start: startedAt || Date.now() } : undefined, text: elapsed }),
        startedAt ? h("span", { class: "run-placeholder-note", text: formatRelative(startedAt) }) : null,
      ),
    ),
    h("div", { class: "run-meta" },
      run.cwd ? h("span", null, icon("folder", { size: 11 }), h("code", { text: toText(run.cwd) })) : null,
      requestId ? h("span", null, "ID ", h("code", { text: shortId(requestId, 12) })) : null,
      run.pid ? h("span", null, "PID ", h("code", { text: String(run.pid) })) : null,
      status === "pending" && run.approvalId ? h("span", null, "Approval ", h("code", { text: shortId(run.approvalId, 10) })) : null,
    ),
    h("div", { class: "terminal" },
      h("div", { class: "terminal-bar" },
        h("span", { class: "terminal-label" },
          h("span", { class: "status-dot", dataset: { tone: isLive ? "cyan" : status === "error" || status === "denied" ? "danger" : "muted" } }),
          isLive ? "LIVE OUTPUT" : "OUTPUT",
        ),
        h("span", { class: "terminal-stats", text: bytesLabel }),
        h("div", { class: "terminal-actions" },
          h("button", { type: "button", class: "btn btn-sm", disabled: !output, "aria-label": "Copy output", title: "Copy output", onClick: () => ctx.copyRunOutput(requestId) }, icon("copy", { size: 11 }), "Copy"),
          h("button", { type: "button", class: "btn btn-sm", disabled: !output, "aria-label": "Clear output from this panel", title: "Clear output from this panel (does not stop the run)", onClick: () => ctx.clearRunOutput(requestId) }, icon("minus", { size: 11 }), "Clear"),
        ),
      ),
      h("pre", {
        class: `terminal-pre${output ? "" : " is-empty"}`,
        dataset: { outputFor: requestId, focusKey: `run-output-${requestId}`, empty: output ? "0" : "1" },
        tabindex: "0",
        role: "group",
        "aria-label": `Output for ${toText(run.command, "run")}`,
        text: output || placeholder,
      }),
    ),
    h("div", { class: "run-foot" },
      startedAt ? h("span", { class: "run-exit", text: `started ${formatTime(startedAt)}` }) : null,
      status === "done" || status === "error" || status === "denied"
        ? h("span", { class: `run-exit ${exitTone}`, text: exitLabel(run.code, run.signal) })
        : null,
      run.durationMs !== null && run.durationMs !== undefined ? h("span", { class: "run-exit", text: formatDuration(run.durationMs) }) : null,
      status === "running" && run.approvalId ? h("span", { class: "run-exit is-warn", text: "approval linked" }) : null,
      h("span", { class: "toolbar-spacer" }),
      status === "pending"
        ? h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.navigate("approvals") }, icon("shield", { size: 12 }), "Review approvals")
        : null,
      canCancel
        ? h("button", { type: "button", class: "btn btn-sm btn-danger-ghost", disabled: !connected(ctx), onClick: () => ctx.cancelRun(requestId) }, icon("stop", { size: 12 }), "Cancel run")
        : null,
    ),
  );
}

/* ---------- Files ---------- */

export function renderFiles(ctx) {
  const { state } = ctx;
  const files = state.files;
  const roots = asArray(files.roots);
  const projects = asArray(files.projects);
  const path = toText(files.path);

  const rail = h("aside", { class: "files-rail", "aria-label": "Allowed locations" },
    h("section", { class: "rail-section panel" },
      h("div", { class: "panel-body" },
        h("div", { class: "rail-head" },
          h("span", { class: "rail-title", text: "Allowed roots" }),
          h("button", { type: "button", class: "btn btn-sm btn-icon", title: "Edit allowed roots in Settings", "aria-label": "Edit allowed roots in Settings", onClick: () => ctx.navigate("settings") }, icon("settings", { size: 12 })),
        ),
        roots.length
          ? h("div", { class: "rail-body" }, roots.map((root) => renderRootItem(ctx, root, path)))
          : h("p", { class: "rail-empty", text: "No allowed roots configured. Add one in Settings before browsing files." }),
        h("div", { class: "rail-head", style: { marginTop: "12px" } },
          h("span", { class: "rail-title", text: "Projects" }),
          h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": "Add project", title: "Add project", disabled: !connected(ctx), onClick: () => ctx.addProject() }, icon("plus", { size: 12 })),
        ),
        projects.length
          ? h("div", { class: "rail-body" }, projects.map((project) => renderProjectItem(ctx, project, path)))
          : h("p", { class: "rail-empty", text: "Projects are extra roots with a friendly name. Add a folder to get started." }),
        h("div", { class: "rail-head", style: { marginTop: "12px" } },
          h("span", { class: "rail-title", text: "Read-only browser" }),
        ),
        h("p", { class: "rail-empty", text: "Browsing and previews never modify files. New folders and project changes are submitted for approval." }),
      ),
    ),
  );

  const main = h("section", { class: "panel files-main", "aria-label": "File browser" },
    h("div", { class: "files-toolbar" },
      renderBreadcrumb(ctx, path),
      h("div", { class: "toolbar" },
        h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": "Copy current path", title: "Copy current path", disabled: !path, onClick: () => ctx.copy(path, "Path copied") }, icon("copy", { size: 13 })),
        h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": "Refresh folder", title: "Refresh folder", disabled: !path || !connected(ctx), onClick: () => ctx.refreshFiles() }, icon("refresh", { size: 13 })),
        h("button", { type: "button", class: "btn btn-sm", disabled: !path || !connected(ctx) || state.emergency.engaged, onClick: () => ctx.newFolder() }, icon("plus", { size: 13 }), "New folder"),
      ),
    ),
    renderFileBody(ctx, files, path),
    h("div", { class: "files-status" },
      h("span", { text: files.loading ? "Loading…" : path ? `${asArray(files.entries).length} ${asArray(files.entries).length === 1 ? "item" : "items"}` : "Select an allowed root" }),
      h("span", { class: "toolbar-spacer" }),
      files.updatedAt ? h("span", { text: `Updated ${formatTime(files.updatedAt)}` }) : null,
      h("button", { type: "button", class: "btn btn-sm", disabled: !path || !connected(ctx), onClick: () => ctx.reveal(path) }, icon("external", { size: 12 }), "Reveal in Explorer"),
    ),
  );

  const intro = sectionIntro("Files", "Browse inside allowed roots. Changes are routed through approvals.", null);
  return h("div", { class: "view-stack" }, intro, h("div", { class: "files-layout" }, rail, main));
}

function renderRootItem(ctx, root, currentPath) {
  const rootPath = toText(root.path);
  const active = isPathWithin(currentPath, rootPath, ctx.state.server?.platform || ctx.state.boot?.platform || "win32");
  const name = root.kind === "project" ? toText(root.name, basename(rootPath)) : basename(rootPath) || rootPath;
  return h("button", {
    type: "button",
    class: `root-item${active ? " is-active" : ""}`,
    onClick: () => ctx.loadFiles(rootPath),
    title: rootPath,
  },
    h("span", { class: "nav-icon", "aria-hidden": "true" }, icon("hardDrive", { size: 15 })),
    h("span", { class: "root-copy" },
      h("span", { class: "root-name", text: name }),
      h("span", { class: "root-path", text: rootPath }),
    ),
    active ? h("span", { class: "nav-icon", "aria-hidden": "true" }, icon("check", { size: 12 })) : null,
  );
}

function renderProjectItem(ctx, project, currentPath) {
  const projectPath = toText(project.path);
  const active = isPathWithin(currentPath, projectPath, ctx.state.server?.platform || ctx.state.boot?.platform || "win32");
  const name = toText(project.name, basename(projectPath));
  return h("div", { class: `root-item has-action${active ? " is-active" : ""}` },
    h("button", {
      type: "button",
      class: "root-select",
      onClick: () => ctx.loadFiles(projectPath),
      title: projectPath,
    },
      h("span", { class: "nav-icon", "aria-hidden": "true" }, icon("folderOpen", { size: 15 })),
      h("span", { class: "root-copy" },
        h("span", { class: "root-name", text: name }),
        h("span", { class: "root-path", text: projectPath }),
      ),
    ),
    h("span", { class: "root-action" },
      h("button", {
        type: "button",
        class: "btn btn-sm btn-icon",
        "aria-label": `Remove project ${name}`,
        title: "Remove project",
        disabled: !connected(ctx),
        onClick: () => ctx.removeProject(project),
      }, icon("trash", { size: 11 })),
    ),
  );
}

function renderBreadcrumb(ctx, path) {
  if (!path) {
    return h("nav", { class: "breadcrumb", "aria-label": "Breadcrumb" }, h("span", { class: "crumb", text: "No location selected" }));
  }
  const platform = ctx.state.server?.platform || ctx.state.boot?.platform || "win32";
  const segments = pathSegments(path, platform);
  if (!segments.length) segments.push({ label: path, path });
  const nodes = [];
  segments.forEach((segment, index) => {
    if (index > 0) nodes.push(h("span", { class: "crumb-sep", "aria-hidden": "true", text: platform === "win32" ? "\\" : "/" }));
    const isLast = index === segments.length - 1;
    nodes.push(h("button", {
      type: "button",
      class: "crumb",
      "aria-current": isLast ? "location" : undefined,
      title: segment.path,
      onClick: () => { if (!isLast) ctx.loadFiles(segment.path); },
    }, segment.label));
  });
  return h("nav", { class: "breadcrumb", "aria-label": "Breadcrumb" }, nodes);
}

function renderFileBody(ctx, files, path) {
  if (files.loading) {
    return h("div", { class: "table-scroll", "aria-busy": "true", "aria-label": "Loading folder" },
      h("table", { class: "file-table" },
        h("colgroup", null, h("col", { style: { width: "58%" } }), h("col", { style: { width: "12%" } }), h("col", { style: { width: "19%" } }), h("col", { style: { width: "11%" } })),
        h("thead", null, h("tr", null, h("th", { text: "Name" }), h("th", { text: "Size" }), h("th", { text: "Modified" }), h("th", { text: "Actions" }))),
      ),
      h("div", null, [0, 1, 2, 3, 4].map(() => h("div", { class: "skeleton-row" }, h("div", { class: "skeleton skeleton-line" }), h("div", { class: "skeleton skeleton-line" }), h("div", { class: "skeleton skeleton-line" })))),
    );
  }
  if (files.error) {
    return h("div", { class: "panel-body" },
      h("div", { class: "error-state", role: "alert" },
        icon("alert", { size: 16 }),
        h("div", null,
          h("strong", { text: "Could not open this location" }),
          h("div", { text: toText(files.error) }),
          h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.refreshFiles() }, "Retry"),
        ),
      ),
    );
  }
  if (!path) {
    return emptyState({
      iconName: "folderOpen",
      tone: "cyan",
      title: "Choose a location",
      message: "Select an allowed root or project from the left to browse. Arbiter never reads outside those roots.",
      actions: asArray(files.roots).length ? [{ label: "Open first root", class: "btn btn-sm", onClick: () => ctx.loadFiles(files.roots[0].path) }] : [{ label: "Configure roots", class: "btn btn-sm btn-lime-ghost", onClick: () => ctx.navigate("settings") }],
    });
  }
  if (!asArray(files.entries).length) {
    return emptyState({
      iconName: "folderOpen",
      title: "This folder is empty",
      message: "There are no visible files or subfolders here. Hidden system entries may be omitted by the service.",
      actions: [{
        label: "New folder",
        class: "btn btn-sm btn-lime-ghost",
        icon: "plus",
        disabled: !connected(ctx) || ctx.state.emergency.engaged,
        title: ctx.state.emergency.engaged ? "Reset the emergency stop before changing files." : connected(ctx) ? "" : "Reconnect to Arbiter before changing files.",
        onClick: () => ctx.newFolder(),
      }],
    });
  }

  const entries = [...asArray(files.entries)].sort((a, b) => {
    const aDir = a.type === "directory" ? 0 : 1;
    const bDir = b.type === "directory" ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return toText(a.name).localeCompare(toText(b.name), undefined, { numeric: true, sensitivity: "base" });
  });

  return h("div", { class: "table-scroll" },
    h("table", { class: "file-table", "aria-label": "Folder contents" },
      h("colgroup", null, h("col", { style: { width: "58%" } }), h("col", { style: { width: "12%" } }), h("col", { style: { width: "19%" } }), h("col", { style: { width: "11%" } })),
      h("thead", null,
        h("tr", null,
          h("th", { scope: "col", text: "Name" }),
          h("th", { scope: "col", text: "Size" }),
          h("th", { scope: "col", text: "Modified" }),
          h("th", { scope: "col", text: "Actions" }),
        ),
      ),
      h("tbody", null, entries.map((entry) => {
        const isDir = entry.type === "directory";
        const name = toText(entry.name || basename(entry.path), "(unnamed)");
        return h("tr", {
          onDblClick: () => isDir ? ctx.loadFiles(entry.path) : ctx.openPreview(entry),
        },
          h("td", null,
            h("div", { class: "file-cell" },
              h("span", { class: "file-icon", dataset: { type: isDir ? "directory" : "file" }, "aria-hidden": "true" }, icon(isDir ? "folder" : "fileText", { size: 13 })),
              h("span", { style: { minWidth: "0" } },
                h("button", {
                  type: "button",
                  class: `file-name-btn${isDir ? " is-dir" : ""}`,
                  title: toText(entry.path),
                  onClick: () => isDir ? ctx.loadFiles(entry.path) : ctx.openPreview(entry),
                }, name),
                entry.hidden ? h("span", { class: "file-sub", text: "hidden" }) : null,
              ),
            ),
          ),
          h("td", { class: "file-size", text: isDir ? "—" : formatBytes(entry.size) }),
          h("td", { class: "file-mtime", text: entry.mtime ? formatTime(entry.mtime, { seconds: false, date: true }) : "—" }),
          h("td", null,
            h("span", { class: "file-actions" },
              h("button", {
                type: "button",
                class: "btn btn-sm btn-icon",
                "aria-label": isDir ? `Open ${name}` : `Preview ${name}`,
                title: isDir ? "Open folder" : "Preview file",
                onClick: () => isDir ? ctx.loadFiles(entry.path) : ctx.openPreview(entry),
              }, icon(isDir ? "folderOpen" : "eye", { size: 12 })),
              h("button", {
                type: "button",
                class: "btn btn-sm btn-icon",
                "aria-label": `Reveal ${name} in Explorer`,
                title: "Reveal in Explorer",
                disabled: !connected(ctx),
                onClick: () => ctx.reveal(entry.path),
              }, icon("external", { size: 12 })),
            ),
          ),
        );
      })),
    ),
  );
}

/* ---------- History ---------- */

function historyDecision(entry) {
  const value = toText(entry.decision).toLowerCase();
  if (value === "approve" || value === "approved") return { label: "approved", tone: "lime" };
  if (value === "deny" || value === "denied") return { label: "denied", tone: "danger" };
  if (value === "auto" || value === "auto-approved") return { label: "auto", tone: "cyan" };
  if (value === "pending") return { label: "pending", tone: "amber" };
  return { label: value || "—", tone: "muted" };
}

export function renderHistory(ctx) {
  const { state } = ctx;
  const entries = historyEntries(state);
  const hist = state.history;

  const intro = sectionIntro(
    "Audit history",
    "Every approval decision and completed run reported by the service. Filter locally; nothing leaves this panel.",
    h("div", { class: "toolbar" },
      h("button", { type: "button", class: "btn btn-sm", disabled: !connected(ctx) || hist.loading, onClick: () => ctx.refreshHistory() }, icon("refresh", { size: 13 }), "Refresh"),
    ),
  );

  if (!hist.loaded && hist.loading) {
    return h("div", { class: "view-stack" }, intro, panel({ body: h("div", { class: "loading-block" }, h("span", { class: "spinner" }), "Loading audit history…") }));
  }

  if (hist.error) {
    return h("div", { class: "view-stack" }, intro, panel({
      body: h("div", { class: "error-state", role: "alert" },
        icon("alert", { size: 16 }),
        h("div", null, h("strong", { text: "History unavailable" }), h("div", { text: toText(hist.error) }), h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.refreshHistory() }, "Retry")),
      ),
    }));
  }

  const search = h("input", { type: "search", class: "input input-sm", placeholder: "Search commands, paths, reasons…", value: hist.query, "aria-label": "Search history" });
  const kindSelect = h("select", { class: "select input-sm", "aria-label": "Filter by kind" },
    h("option", { value: "all", text: "All kinds" }),
    h("option", { value: "exec", text: "Commands" }),
    h("option", { value: "file", text: "File operations" }),
    h("option", { value: "project", text: "Projects" }),
    h("option", { value: "config", text: "Settings" }),
    h("option", { value: "emergency", text: "Emergency" }),
  );
  kindSelect.value = hist.kind || "all";
  const decisionSelect = h("select", { class: "select input-sm", "aria-label": "Filter by decision" },
    h("option", { value: "all", text: "All decisions" }),
    h("option", { value: "approved", text: "Approved" }),
    h("option", { value: "denied", text: "Denied" }),
    h("option", { value: "pending", text: "Pending" }),
  );
  decisionSelect.value = hist.decision || "all";
  const riskSelect = h("select", { class: "select input-sm", "aria-label": "Filter by risk" },
    h("option", { value: "all", text: "All risk" }),
    h("option", { value: "low", text: "Low" }),
    h("option", { value: "medium", text: "Medium" }),
    h("option", { value: "high", text: "High" }),
    h("option", { value: "critical", text: "Critical" }),
  );
  riskSelect.value = hist.risk || "all";

  const count = h("span", { class: "history-count", text: `${entries.length} entries` });
  const tbody = h("tbody");

  const buildEmptyRow = (title, message) => h("tr", { class: "history-empty-row" },
    h("td", { colSpan: "7" }, emptyState({
      iconName: "history",
      title,
      message,
      actions: title === "No history yet" ? [] : [{ label: "Clear filters", class: "btn btn-sm", onClick: () => resetHistoryFilters() }],
    })),
  );

  const apply = () => {
    const query = search.value.trim().toLowerCase();
    const kind = kindSelect.value;
    const decision = decisionSelect.value;
    const risk = riskSelect.value;
    state.history.query = search.value;
    state.history.kind = kind;
    state.history.decision = decision;
    state.history.risk = risk;

    const filtered = entries.filter((entry) => {
      if (query) {
        const haystack = [
          entry.command, entry.path, entry.targetPath, entry.reason, entry.title, entry.message,
          entry.source?.site, entry.kind, entry.decision, entry.risk?.level, entry.requestId, entry.opId,
        ].filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      if (kind !== "all") {
        if (kind === "file" && !toText(entry.kind).startsWith("file_") && entry.kind !== "fs") return false;
        if (kind !== "file" && entry.kind !== kind && !(kind === "exec" && entry.kind === "command")) return false;
      }
      if (decision !== "all") {
        const value = toText(entry.decision).toLowerCase();
        if (decision === "approved" && !["approve", "approved", "auto"].includes(value)) return false;
        if (decision === "denied" && !["deny", "denied"].includes(value)) return false;
        if (decision === "pending" && value !== "pending") return false;
      }
      if (risk !== "all" && entry.risk?.level !== risk) return false;
      return true;
    });

    count.textContent = `${filtered.length} of ${entries.length} entries`;
    if (!filtered.length) {
      tbody.replaceChildren(buildEmptyRow(entries.length ? "No matching entries" : "No history yet", entries.length ? "Try a broader search or clear the filters." : "Approvals and completed runs reported by the service will appear here."));
      return;
    }
    tbody.replaceChildren(...filtered.map((entry) => {
      const decisionInfo = historyDecision(entry);
      const detail = entryDetail(entry);
      const isPathEntry = Boolean(entry.path || entry.targetPath);
      const when = entry.ts ?? entry.at ?? entry.createdAt;
      return h("tr", {
        class: "history-row",
        tabindex: "0",
        "aria-label": `View details for ${toText(detail).slice(0, 100)}. Press Enter to open.`,
        onClick: () => ctx.showHistoryDetails(entry),
        onKeyDown: (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            ctx.showHistoryDetails(entry);
          }
        },
      },
        h("td", { class: "history-time", text: when ? formatTime(when, { date: true }) : "—" }),
        h("td", { class: "history-kind", text: kindLabel(entry.kind) }),
        h("td", null,
          h("span", { class: "history-detail", text: isPathEntry ? basename(entry.path || entry.targetPath) || detail : detail, title: detail }),
          h("span", { class: "history-detail-sub", text: entry.command && entry.reason ? entry.reason : isPathEntry ? (entry.path || entry.targetPath) : (entry.cwd || entry.source?.site || "") }),
        ),
        h("td", null, entry.risk?.level && entry.risk.level !== "unknown" ? riskBadge(entry.risk) : h("span", { class: "badge badge-muted", text: "unrated" })),
        h("td", null, decisionBadge(decisionInfo.label, entry.scope)),
        h("td", null, h("span", { class: `run-exit ${Number(entry.code) === 0 ? "is-good" : entry.code !== null && entry.code !== undefined ? "is-bad" : ""}`, text: entry.code === null || entry.code === undefined ? (entry.error ? "error" : "—") : exitLabel(entry.code, entry.signal) })),
        h("td", { class: "history-time", text: entry.durationMs !== null && entry.durationMs !== undefined ? formatDuration(entry.durationMs) : "—" }),
      );
    }));
  };

  const resetHistoryFilters = () => {
    search.value = "";
    kindSelect.value = "all";
    decisionSelect.value = "all";
    riskSelect.value = "all";
    apply();
  };

  search.addEventListener("input", apply);
  kindSelect.addEventListener("change", apply);
  decisionSelect.addEventListener("change", apply);
  riskSelect.addEventListener("change", apply);
  apply();

  const toolbar = h("div", { class: "history-toolbar" },
    h("div", { class: "search-box" }, icon("search", { size: 13 }), search),
    kindSelect,
    decisionSelect,
    riskSelect,
    h("span", { class: "toolbar-spacer" }),
    count,
    h("button", { type: "button", class: "btn btn-sm", onClick: () => resetHistoryFilters() }, icon("filter", { size: 12 }), "Reset"),
  );

  const table = h("div", { class: "table-scroll" },
    h("table", { class: "history-table", "aria-label": "Audit history" },
      h("thead", null,
        h("tr", null,
          h("th", { scope: "col", text: "Time" }),
          h("th", { scope: "col", text: "Kind" }),
          h("th", { scope: "col", text: "Command / path" }),
          h("th", { scope: "col", text: "Risk" }),
          h("th", { scope: "col", text: "Decision" }),
          h("th", { scope: "col", text: "Exit" }),
          h("th", { scope: "col", text: "Duration" }),
        ),
      ),
      tbody,
    ),
  );

  return h("div", { class: "view-stack" }, intro, h("section", { class: "panel" }, toolbar, table));
}

/* ---------- Settings ---------- */

function switchRow({ title, description, checked, disabled = false, onChange, id }) {
  return h("label", { class: "switch-row", for: id },
    h("span", { class: "switch-copy" },
      h("span", { class: "switch-title", text: toText(title) }),
      description ? h("span", { class: "switch-desc", text: toText(description) }) : null,
    ),
    h("span", { class: "switch" },
      h("input", { id, type: "checkbox", checked, disabled, onChange: (event) => onChange(event.target.checked) }),
      h("span", { class: "switch-track", "aria-hidden": "true" }),
    ),
  );
}

function settingsPanel(title, subtitle, body, { className = "", actions = null } = {}) {
  return panel({ title, subtitle, actions, body: h("div", { class: "settings-card-body" }, body), className });
}

export function renderSettings(ctx) {
  const { state } = ctx;
  const config = state.config;
  const token = toText(state.boot?.token);
  const port = state.boot?.port ?? state.server?.port ?? 17373;
  const serviceUrl = `http://127.0.0.1:${port}/`;
  const roots = asArray(config.allowedRoots);
  const projectRoots = asArray(config.projects);
  const disabled = !connected(ctx);
  const ext = state.extension || {};

  const pairingCard = settingsPanel("Pairing", "Connect your browser extension. The local token is never put in a URL.", h("div", { class: "settings-stack" },
    h("div", { class: "token-line" },
      h("code", { class: "token-box", text: token || "No token available from this session", title: token || "" }),
      h("button", { type: "button", class: "btn btn-sm", disabled: !token, onClick: () => ctx.copyToken() }, icon("copy", { size: 12 }), "Copy"),
    ),
    h("div", { class: "pair-actions" },
      h("button", { type: "button", class: "btn btn-primary", disabled: !token, onClick: () => ctx.pairExtension() }, icon("link", { size: 15 }), "Pair browser extension"),
      h("button", { type: "button", class: "btn", disabled: !token, onClick: () => ctx.copyPairingDetails() }, icon("copy", { size: 14 }), "Copy pairing details"),
      h("span", { class: "chip", text: `port ${port}` }),
      h("span", { class: "chip chip-cyan", text: "role: control" }),
    ),
    state.pairHint
      ? h("div", { class: "pair-hint", role: "status" },
          icon("checkCircle", { size: 14 }),
          h("span", null, h("strong", { text: "Pairing signal sent." }), " Keep the browser extension installed — it receives the token from this handshake. If nothing happens, use the manual steps or copy the token."),
        )
      : null,
    h("details", { class: "manual-pair" },
      h("summary", { text: "Manual pairing steps" }),
      h("ol", { class: "manual-steps" },
        h("li", { text: "Keep the Arbiter extension installed and enabled in your browser." }),
        h("li", null, "Open the extension’s pairing panel, paste the token above and port ", h("code", { text: String(port) }), ", then save."),
        h("li", null, "Open ", h("a", { href: "https://abliterator.ai/", target: "_blank", rel: "noopener noreferrer" }, "abliterator.ai"), " and confirm the HUD reports Connected."),
        h("li", null,
          "If the extension is not installed, ",
          ext.available ? h("a", { href: "/download/extension.xpi", download: "" }, "download the Firefox XPI") : "build it for Firefox with npm run build:xpi",
          " (unsigned; Firefox release requires a signed add-on) or for Chrome/Brave with npm run build:chromium, then reload the chat page.",
        ),
      ),
      h("div", { class: "settings-actions", style: { marginTop: "10px" } },
        h("button", { type: "button", class: "btn btn-sm", disabled: !token, onClick: () => ctx.copy(`${token}`, "Token copied") }, icon("copy", { size: 12 }), "Copy token"),
        h("button", { type: "button", class: "btn btn-sm", disabled: !token, onClick: () => ctx.copy(`http://127.0.0.1:${port}/`, "Service URL copied") }, icon("copy", { size: 12 }), "Copy service URL"),
      ),
    ),
    notice({ tone: "warn", iconName: "shield", title: "Keep this token private.", message: "Anyone with the token and local access can request commands. The service only listens on 127.0.0.1." }),
  ));

  const executionCard = settingsPanel("Execution policy", "Controls applied by the local service, not just this panel.", h("div", null,
    switchRow({
      id: "setting-auto-approve",
      title: "Auto-approve read-only commands",
      description: "Low-risk, read-only commands may run without a manual approval. Writes, deletes, moves, and unknown commands still ask.",
      checked: Boolean(config.autoApproveReadOnly),
      disabled: disabled || state.configPending,
      onChange: (checked) => ctx.setConfig({ autoApproveReadOnly: checked }),
    }),
    switchRow({
      id: "setting-notifications",
      title: "Desktop notifications",
      description: "Show a desktop notification when a new approval arrives or a long command finishes.",
      checked: config.notifications !== false,
      disabled: disabled || state.configPending,
      onChange: (checked) => ctx.setConfig({ notifications: checked }),
    }),
    switchRow({
      id: "setting-block-critical",
      title: "Refuse critical commands outright",
      description: "Off (default): critical commands, such as disk wipes, stop and wait for your explicit approval, even in Full access. On: they are refused with no approval card at all.",
      checked: config.blockCritical === true,
      disabled: disabled || state.configPending,
      onChange: (checked) => ctx.setConfig({ blockCritical: checked }, { message: checked ? "Critical commands are now refused" : "Critical commands now ask first" }),
    }),
    h("div", { class: "field" },
      h("label", { class: "field-label", for: "setting-default-access", text: "Default access for MCP and scripts" }),
      h("div", { class: "field-control" },
        h("select", {
          id: "setting-default-access",
          class: "input",
          disabled: disabled || state.configPending,
          onChange: (event) => ctx.setConfig({ defaultAccess: event.currentTarget.value }, { message: "Default access updated" }),
        },
          h("option", { value: "ask", selected: (config.defaultAccess || "ask") === "ask" }, "Ask — approval card for everything"),
          h("option", { value: "read", selected: config.defaultAccess === "read" }, "Read-only — only read-only actions run"),
          h("option", { value: "full", selected: config.defaultAccess === "full" }, "Full access — no cards (critical commands still ask)"),
        ),
      ),
      h("span", { class: "field-hint", text: "Used when a client sends no access mode, such as MCP clients and scripts. The browser extension always sends its own mode." }),
    ),
    h("form", { class: "form-stack", onSubmit: (event) => { event.preventDefault(); ctx.saveTimeout(event.currentTarget.elements.timeout.value); } },
      h("div", { class: "field" },
        h("label", { class: "field-label", for: "setting-timeout", text: "Default command timeout" }),
        h("div", { class: "field-control" },
          h("input", { id: "setting-timeout", class: "input input-mono", name: "timeout", type: "number", min: "1000", max: "1800000", step: "1000", value: String(config.defaultTimeoutMs ?? 120000), disabled }),
          h("span", { class: "input-suffix", text: "ms · 1s–30min" }),
          h("button", { type: "submit", class: "btn btn-sm", disabled }, "Save"),
        ),
        h("span", { class: "field-hint", text: "Applied to new commands that do not specify their own timeout. The service clamps to 1 second–30 minutes." }),
      ),
    ),
    h("form", { class: "form-stack", onSubmit: (event) => { event.preventDefault(); ctx.saveConcurrency(event.currentTarget.elements.concurrency.value); } },
      h("div", { class: "field" },
        h("label", { class: "field-label", for: "setting-concurrency", text: "Maximum concurrent runs" }),
        h("div", { class: "field-control" },
          h("input", { id: "setting-concurrency", class: "input input-mono", name: "concurrency", type: "number", min: "1", max: "16", step: "1", value: String(config.maxConcurrent ?? 2), disabled }),
          h("button", { type: "submit", class: "btn btn-sm", disabled }, "Save"),
        ),
        h("span", { class: "field-hint", text: "How many process trees may run at once. Extra requests are denied or queued by the service." }),
      ),
    ),
    h("div", { class: "settings-actions" },
      h("button", { type: "button", class: "btn btn-sm", disabled: disabled, onClick: () => ctx.refreshConfig() }, icon("refresh", { size: 12 }), "Reload from service"),
    ),
  ));

  const isWindows = (state.server?.platform ?? state.boot?.platform) === "win32";
  const rules = asArray(config.commandRules);
  const protectedPaths = asArray(config.protectedPaths);
  const ruleEffect = h("select", { class: "input", id: "add-rule-effect", "aria-label": "Rule type", disabled },
    h("option", { value: "allow" }, "Always allow"),
    h("option", { value: "deny" }, "Always deny"),
  );
  const rulePattern = h("input", { class: "input input-mono", id: "add-rule-pattern", placeholder: "git status*", autocomplete: "off", spellcheck: "false", disabled });
  const protectedInput = h("input", { class: "input input-mono", id: "add-protected-path", placeholder: isWindows ? "C:\\Users\\you\\.ssh" : "~/.ssh", autocomplete: "off", spellcheck: "false", disabled });
  const rulesCard = settingsPanel("Rules and protected paths", "Decide once instead of answering the same card forever.", h("div", { class: "settings-stack" },
    h("span", { class: "field-label", text: "Command rules" }),
    rules.length
      ? h("div", { class: "roots-list" }, rules.map((rule) => h("div", { class: "root-row" },
          h("span", { class: `chip ${rule.effect === "deny" ? "chip-deny" : "chip-cyan"}`, text: rule.effect === "deny" ? "deny" : "allow" }),
          h("span", { class: "root-row-copy" },
            h("span", { class: "root-row-path", text: rule.pattern, title: rule.pattern }),
          ),
          h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": `Remove ${rule.effect} rule ${rule.pattern}`, title: "Remove rule", disabled, onClick: () => ctx.removeRule(rule) }, icon("trash", { size: 12 })),
        )))
      : h("div", { class: "inline-empty" }, icon("shield", { size: 14 }), "No rules yet. Every command follows the access mode."),
    h("form", { class: "add-root-form", onSubmit: (event) => { event.preventDefault(); ctx.addRule(ruleEffect.value, rulePattern.value); rulePattern.value = ""; } },
      ruleEffect,
      h("div", { class: "field", style: { flex: "1" } },
        h("label", { class: "visually-hidden", for: "add-rule-pattern", text: "Command pattern" }),
        rulePattern,
      ),
      h("button", { type: "submit", class: "btn btn-sm btn-primary", disabled }, icon("plus", { size: 12 }), "Add rule"),
    ),
    h("span", { class: "field-hint", text: "Use * as a wildcard. A deny rule beats everything and also matches any part of a chained command. An allow rule only matches one plain command (no ;, &&, |, > or $( )), and it never overrides Read-only mode, critical commands or protected paths." }),
    h("span", { class: "field-label", text: "Protected paths" }),
    protectedPaths.length
      ? h("div", { class: "roots-list" }, protectedPaths.map((entry) => h("div", { class: "root-row" },
          h("span", { class: "root-row-icon", "aria-hidden": "true" }, icon("shield", { size: 13 })),
          h("span", { class: "root-row-copy" },
            h("span", { class: "root-row-path", text: entry, title: entry }),
            h("span", { class: "root-row-kind", text: "always asks" }),
          ),
          h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": `Stop protecting ${entry}`, title: "Remove", disabled, onClick: () => ctx.removeProtectedPath(entry) }, icon("trash", { size: 12 })),
        )))
      : h("div", { class: "inline-empty" }, icon("info", { size: 14 }), "No protected paths. Nothing is treated specially."),
    h("form", { class: "add-root-form", onSubmit: (event) => { event.preventDefault(); ctx.addProtectedPath(protectedInput.value); protectedInput.value = ""; } },
      h("div", { class: "field", style: { flex: "1" } },
        h("label", { class: "visually-hidden", for: "add-protected-path", text: "Path to protect" }),
        protectedInput,
      ),
      h("button", { type: "submit", class: "btn btn-sm btn-primary", disabled }, icon("plus", { size: 12 }), "Protect"),
    ),
    h("span", { class: "field-hint", text: "Commands or file changes that touch these folders always need your approval, even in Full access, and are refused in Read-only mode. Everything inside a protected folder counts." }),
  ));

  const startupCard = settingsPanel("Startup", "Start the local service when you sign in to this device.", h("div", null,
    switchRow({
      id: "setting-startup",
      title: "Launch Arbiter at sign-in",
      description: state.startup.known ? (state.startup.enabled ? "Startup is currently enabled." : "Startup is currently disabled.") : "Checking startup status with the service…",
      checked: Boolean(state.startup.enabled),
      disabled: disabled || !state.startup.known || state.startup.pending,
      onChange: (checked) => ctx.setStartup(checked),
    }),
    h("div", { class: "settings-actions", style: { marginTop: "10px" } },
      h("button", { type: "button", class: "btn btn-sm", disabled: disabled || state.startup.pending, onClick: () => ctx.refreshStartup() }, icon("refresh", { size: 12 }), "Refresh status"),
      state.startup.pending ? h("span", { class: "inline-empty" }, h("span", { class: "spinner" }), "Updating…") : null,
    ),
    notice({ iconName: "info", message: "Startup is managed by the operating system. This toggle asks the service to update its own startup entry (HKCU Run on Windows, XDG autostart or a systemd user unit on Linux)." }),
  ));

  const addRootInput = h("input", { class: "input input-mono", id: "add-root-path", placeholder: isWindows ? "C:\\Users\\you\\projects" : "/home/you/projects", autocomplete: "off", spellcheck: "false", disabled });
  const rootsCard = settingsPanel("Allowed roots", "Folders the service may read or write inside. Projects are additional named roots.", h("div", { class: "settings-stack" },
    roots.length
      ? h("div", { class: "roots-list" }, roots.map((root) => h("div", { class: "root-row" },
          h("span", { class: "root-row-icon", "aria-hidden": "true" }, icon("hardDrive", { size: 13 })),
          h("span", { class: "root-row-copy" },
            h("span", { class: "root-row-path", text: toText(root), title: toText(root) }),
            h("span", { class: "root-row-kind", text: "allowed root" }),
          ),
          h("button", { type: "button", class: "btn btn-sm btn-icon", "aria-label": `Remove root ${root}`, title: "Remove root", disabled, onClick: () => ctx.removeRoot(root) }, icon("trash", { size: 12 })),
        )))
      : h("div", { class: "inline-empty" }, icon("folderOpen", { size: 14 }), "No allowed roots configured yet."),
    h("form", { class: "add-root-form", onSubmit: (event) => { event.preventDefault(); ctx.addRoot(addRootInput.value); } },
      h("div", { class: "field", style: { flex: "1" } },
        h("label", { class: "visually-hidden", for: "add-root-path", text: "Folder path to allow" }),
        addRootInput,
      ),
      h("button", { type: "submit", class: "btn btn-sm btn-primary", disabled }, icon("plus", { size: 12 }), "Add root"),
    ),
    h("span", { class: "field-hint", text: "Use an absolute path. Removing a root does not delete files; it only revokes access. Mutating operations still require approval." }),
    notice({
      tone: roots.length || projectRoots.length ? "warn" : "info",
      iconName: roots.length || projectRoots.length ? "warning" : "info",
      message: !roots.length && !projectRoots.length
        ? "No folders are accessible yet. Add a project or allowed root before using files or running commands."
        : roots.length === 1 && !projectRoots.length
          ? "Removing the last allowed root leaves the service unable to browse files until another folder is added."
          : "Removing a root only revokes access to that folder. Projects are additional named roots.",
    }),
  ));

  const mcpSnippet = typeof ctx.getMcpSnippet === "function" ? ctx.getMcpSnippet() : "";
  const mcpCard = settingsPanel("MCP server", "Connect a local MCP client to the same approval and execution engine.", h("div", { class: "settings-stack" },
    h("div", null,
      h("div", { class: "snippet-head" },
        h("span", { class: "field-label", text: "Client configuration" }),
        h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.copyMcpSnippet() }, icon("copy", { size: 12 }), "Copy JSON"),
      ),
      h("pre", { class: "snippet", text: mcpSnippet }),
    ),
    h("span", { class: "field-hint", text: "Replace <install-dir> with this Arbiter checkout. MCP tool calls that mutate or execute still require approval and appear in this panel." }),
  ), { className: "span-2" });

  const server = state.server || {};
  const capabilities = asArray(state.capabilities);
  const serviceCard = settingsPanel("Service info", "Read-only details from the current handshake.", h("div", { class: "settings-stack" },
    h("dl", { class: "service-dl" },
      h("div", null, h("dt", { text: "Service" }), h("dd", { text: toText(server.name, "arbiter") })),
      h("div", null, h("dt", { text: "Version" }), h("dd", { text: toText(server.version ?? state.boot?.version, "—") })),
      h("div", null, h("dt", { text: "Protocol" }), h("dd", { text: String(state.protocol ?? state.boot?.protocol ?? 1) })),
      h("div", null, h("dt", { text: "Platform" }), h("dd", { text: toText(server.platform ?? state.boot?.platform, "win32") })),
      h("div", null, h("dt", { text: "Hostname" }), h("dd", { text: toText(server.hostname, "—") })),
      h("div", null, h("dt", { text: "Port" }), h("dd", { text: String(port) })),
    ),
    capabilities.length ? h("div", null, h("span", { class: "field-label", text: "Capabilities" }), h("div", { class: "capability-list" }, capabilities.map((cap) => h("span", { class: "chip", text: toText(cap) })))) : null,
    notice({ tone: "warn", iconName: "warning", title: "Port changes require a service restart.", message: "Changing the listening port is a service configuration step. Restart Arbiter, then reload this panel; it reconnects to the new port from /api/bootstrap." }),
  ));

  const extCard = settingsPanel("Browser extension", "Install the helper that teaches the AI the Arbiter tool fence and relays approvals.", h("div", { class: "settings-stack" },
    ext.checking
      ? h("div", { class: "loading-block", style: { minHeight: "74px" } }, h("span", { class: "spinner" }), "Checking for a downloadable build…")
      : ext.available
        ? h("a", { class: "download-link", href: "/download/extension.xpi", download: "" },
            h("span", { class: "quick-icon", "aria-hidden": "true" }, icon("download", { size: 15 })),
            h("span", { class: "quick-copy" },
              h("span", { class: "quick-title", text: "Download extension.xpi" }),
              h("span", { class: "quick-sub", text: "Firefox package · unsigned; release builds require signing" }),
            ),
            h("span", { class: "quick-chevron", "aria-hidden": "true" }, icon("arrowRight", { size: 14 })),
          )
        : notice({ iconName: "info", title: "No Firefox XPI is being served.", message: "Build Firefox with npm run build:xpi (unsigned; release Firefox requires signing). For Chrome or Brave, run npm run build:chromium and load dist\\chromium as an unpacked extension." }),
    h("div", { class: "settings-actions" },
      h("button", { type: "button", class: "btn btn-sm", disabled: ext.checking, onClick: () => ctx.probeExtension() }, icon("refresh", { size: 12 }), "Check again"),
      h("button", { type: "button", class: "btn btn-sm", onClick: () => ctx.openGuide() }, icon("download", { size: 12 }), "Installation guide"),
    ),
    notice({ iconName: "info", message: `Service URL: ${serviceUrl} · pairing port ${port}. This panel hands over the token with an arbiter:pair message only when you press the pairing button.` }),
  ));

  return h("div", { class: "view-stack" },
    sectionIntro("Settings", "Pair the extension and choose which folders it can access. Less-used controls are below.", null),
    h("div", { class: "settings-grid" },
      pairingCard,
      rootsCard,
    ),
    h("details", {
      class: "settings-advanced",
      // Keep it open across re-renders; otherwise every toggle inside collapses the section.
      open: Boolean(state.settingsAdvancedOpen),
      onToggle: (event) => { state.settingsAdvancedOpen = event.currentTarget.open; },
    },
      h("summary", { class: "settings-advanced-summary" },
        h("span", { class: "settings-advanced-icon", "aria-hidden": "true" }, icon("settings", { size: 15 })),
        h("span", { class: "settings-advanced-copy" },
          h("strong", { text: "Advanced settings" }),
        h("span", { text: "Execution policy, rules, startup, MCP, service details, and browser install" }),
        ),
        h("span", { class: "settings-advanced-indicator", "aria-hidden": "true" }, icon("chevronDown", { size: 14 })),
      ),
      h("div", { class: "settings-grid settings-advanced-grid" },
        executionCard,
        rulesCard,
        startupCard,
        mcpCard,
        serviceCard,
        extCard,
      ),
    ),
  );
}

/* @@VIEWS_PART4@@ */
