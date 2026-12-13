import { toNumber, toText, truncateMiddle } from "./util.js";

const RISK_LEVELS = new Set(["low", "medium", "high", "critical"]);

export function formatTime(ts, { seconds = true, date = false } = {}) {
  const value = toNumber(ts);
  if (value === null) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
  });
  if (date || !sameDay) {
    return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
  }
  return time;
}

export function formatRelative(ts) {
  const value = toNumber(ts);
  if (value === null) return "—";
  const diff = Date.now() - value;
  if (diff < 0) return "just now";
  const sec = Math.round(diff / 1000);
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatTime(value, { date: true });
}

export function formatDuration(ms) {
  const value = toNumber(ms);
  if (value === null || value < 0) return "—";
  if (value < 1000) return `${Math.max(0, Math.round(value))} ms`;
  if (value < 60000) {
    const sec = value / 1000;
    return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} s`;
  }
  const totalSec = Math.round(value / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return `${min}m ${String(sec).padStart(2, "0")}s`;
  const hours = Math.floor(min / 60);
  return `${hours}h ${String(min % 60).padStart(2, "0")}m`;
}

export function formatCountdown(ms) {
  const value = Math.max(0, toNumber(ms, 0));
  const total = Math.ceil(value / 1000);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  if (min >= 60) {
    const hours = Math.floor(min / 60);
    return `${hours}:${String(min % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }
  return `${min}:${String(sec).padStart(2, "0")}`;
}

export function formatBytes(bytes) {
  const value = toNumber(bytes);
  if (value === null || value < 0) return "—";
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[index]}`;
}

export function formatSizeLimit(bytes) {
  return `${formatBytes(bytes)} limit`;
}

export function basename(path) {
  const value = toText(path).replace(/[\\/]+$/, "");
  if (!value) return "";
  const index = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  return index === -1 ? value : value.slice(index + 1);
}

export function dirname(path) {
  const value = toText(path).replace(/[\\/]+$/, "");
  const index = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  if (index <= 0) return value;
  return value.slice(0, index);
}

export function joinPath(base, name, platform = "win32") {
  const windows = platform === "win32";
  const separator = windows ? "\\" : "/";
  const rawBase = toText(base);
  const cleanName = toText(name).replace(windows ? /^[\\/]+/ : /^\/+/, "");
  const cleanBase = rawBase.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  if (!cleanBase) return !windows && rawBase.startsWith("/") ? `${separator}${cleanName}` : cleanName;
  return `${cleanBase}${separator}${cleanName}`;
}

export function normalizePathKey(path, platform = "win32") {
  const value = toText(path);
  if (platform !== "win32") return value.replace(/\/+$/, "") || (value.startsWith("/") ? "/" : "");
  return value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

export function isSamePath(a, b, platform = "win32") {
  return normalizePathKey(a, platform) === normalizePathKey(b, platform);
}

export function pathSegments(path, platform = "win32") {
  const input = toText(path);
  if (platform !== "win32") {
    if (!input) return [];
    const segments = [];
    let acc = input.startsWith("/") ? "/" : "";
    if (acc) segments.push({ label: "/", path: acc });
    for (const part of input.split("/").filter(Boolean)) {
      acc = acc ? (acc.endsWith("/") ? `${acc}${part}` : `${acc}/${part}`) : part;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }
  const raw = input.replace(/\//g, "\\");
  if (!raw) return [];
  const segments = [];
  let rest = raw;
  let acc = "";

  const drive = /^([A-Za-z]:)(\\.*)?$/.exec(raw);
  if (drive) {
    acc = `${drive[1]}\\`;
    segments.push({ label: drive[1], path: acc });
    rest = (drive[2] || "").replace(/^\\/, "");
  } else if (raw.startsWith("\\\\")) {
    const parts = raw.slice(2).split("\\").filter(Boolean);
    if (parts.length) {
      acc = `\\\\${parts[0]}`;
      segments.push({ label: `\\\\${parts[0]}`, path: acc });
      rest = parts.slice(1).join("\\");
    }
  } else {
    rest = raw.replace(/^\\+/, "");
  }

  for (const part of rest.split("\\").filter(Boolean)) {
    acc = acc ? (acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`) : part;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function shortId(id, length = 10) {
  const value = toText(id);
  if (!value) return "—";
  if (value.length <= length) return value;
  return `${value.slice(0, length)}…`;
}

export function titleCase(value) {
  return toText(value)
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function kindLabel(kind) {
  const value = toText(kind, "exec");
  const map = {
    exec: "Command",
    file_write: "File write",
    file_delete: "File delete",
    file_move: "File move",
    file_mkdir: "New folder",
    project: "Project",
    config: "Settings",
    emergency: "Emergency stop",
    startup: "Startup",
    fs: "Files",
  };
  return map[value] || titleCase(value);
}

export function defaultApprovalTitle(kind) {
  const map = {
    exec: "Run command",
    file_write: "Write file",
    file_delete: "Delete path",
    file_move: "Move file",
    file_mkdir: "Create folder",
  };
  return map[toText(kind)] || "Approval request";
}

export function normalizeRisk(risk) {
  if (typeof risk === "string") {
    const level = risk.toLowerCase();
    return { level: RISK_LEVELS.has(level) ? level : "unknown", score: null, readOnly: false, reasons: [], tags: [] };
  }
  const obj = risk && typeof risk === "object" ? risk : {};
  const level = toText(obj.level, "unknown").toLowerCase();
  return {
    level: RISK_LEVELS.has(level) ? level : "unknown",
    score: toNumber(obj.score),
    readOnly: Boolean(obj.readOnly),
    reasons: Array.isArray(obj.reasons) ? obj.reasons.filter((item) => typeof item === "string" && item.trim()).slice(0, 8) : [],
    tags: Array.isArray(obj.tags) ? obj.tags.filter((item) => typeof item === "string" && item.trim()).slice(0, 8) : [],
  };
}

export function riskTone(level) {
  if (level === "critical" || level === "high") return "danger";
  if (level === "medium") return "amber";
  if (level === "low") return "cyan";
  return "muted";
}

export function riskLabel(level) {
  return level === "unknown" ? "unrated" : level;
}

export function statusTone(status) {
  const map = {
    running: "cyan",
    pending: "amber",
    approved: "lime",
    done: "muted",
    complete: "muted",
    error: "danger",
    denied: "danger",
    cancelled: "amber",
    timedout: "amber",
  };
  return map[toText(status).toLowerCase()] || "muted";
}

export function runtimeLabel(runtime) {
  const map = { powershell: "PowerShell", pwsh: "PowerShell 7", cmd: "Command Prompt", bash: "Bash", node: "Node.js", python: "Python" };
  return map[toText(runtime).toLowerCase()] || toText(runtime, "shell");
}

export function shortPath(path, max = 58) {
  return truncateMiddle(path, max);
}

export function exitLabel(code, signal) {
  if (code === null || code === undefined) {
    if (signal) return `signal ${signal}`;
    return "no exit code";
  }
  return `exit ${code}`;
}
