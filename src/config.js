import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expandPath, normalizeForCompare } from './util/paths.js';
import { DEFAULT_PROTECTED_PATHS, normalizeProtectedPaths, normalizeRules } from './engine/rules.js';

export const APP_NAME = 'arbiter';
export const APP_VERSION = '0.2.0';
export const PROTOCOL_VERSION = 1;

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, '..');

export function defaultDataDir() {
  return process.env.ARBITER_HOME || path.join(os.homedir(), '.arbiter');
}

function normalizeDefaultAccess(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return mode === 'read' || mode === 'full' ? mode : 'ask';
}

const DEFAULTS = Object.freeze({
  version: 1,
  port: 17373,
  host: '127.0.0.1',
  token: '',
  allowedRoots: [],
  projects: [],
  autoApproveReadOnly: false,
  defaultAccess: 'ask',
  commandRules: [],
  protectedPaths: DEFAULT_PROTECTED_PATHS,
  blockCritical: false,
  redactAudit: true,
  notifications: true,
  defaultTimeoutMs: 120_000,
  maxTimeoutMs: 1_800_000,
  approvalTimeoutMs: 300_000,
  maxConcurrent: 4,
  maxOutputBytes: 2_000_000,
  maxSessions: 6,
  maxSessionMs: 86_400_000,
  sessionIdleTimeoutMs: 0,
  network: {
    allowHosts: [],
    maxBytes: 524_288,
    timeoutMs: 20_000,
    followRedirects: 3,
  },
  runner: {
    enabled: true,
    maxOutputBytes: 1_048_576,
    defaultTimeoutMs: 120_000,
    maxTimeoutMs: 3_600_000,
    signalGraceMs: 5_000,
    maxSessions: 8,
    pty: 'auto',
    dryRun: false,
    redact: true,
    sandbox: {
      enabled: false,
      maxMemoryMb: 2_048,
      maxProcesses: 64,
    },
    profile: {
      allow: [],
      deny: [],
    },
    hosts: [],
  },
  theme: 'dark',
});

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function safeName(value, fallback = 'project') {
  const text = String(value ?? '').trim().slice(0, 80);
  return text || fallback;
}

function normalizeRoots(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const roots = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    let expanded = expandPath(value.trim());
    if (!path.isAbsolute(expanded)) expanded = path.resolve(os.homedir(), expanded);
    const key = normalizeForCompare(expanded);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(expanded);
  }
  return roots;
}

function normalizeProjects(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const projects = [];
  for (const item of values) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = typeof item.path === 'string' ? expandPath(item.path.trim()) : '';
    if (!rawPath || !path.isAbsolute(rawPath)) continue;
    const key = normalizeForCompare(rawPath);
    if (seen.has(key)) continue;
    seen.add(key);
    projects.push({ name: safeName(item.name, path.basename(rawPath)), path: rawPath });
  }
  return projects;
}

function isHostname(value) {
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

function normalizeAllowHosts(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const hosts = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    let host = value.trim().toLowerCase().replace(/\.$/, '');
    if (!host) continue;
    if (host.startsWith('*.')) {
      const rest = host.slice(2);
      if (!isHostname(rest)) continue;
      host = `*.${rest}`;
    } else if (!isHostname(host)) {
      continue;
    }
    if (seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

function normalizeNetwork(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    allowHosts: normalizeAllowHosts(raw.allowHosts),
    maxBytes: clampInt(raw.maxBytes, 1, 16_000_000, DEFAULTS.network.maxBytes),
    timeoutMs: clampInt(raw.timeoutMs, 1_000, 120_000, DEFAULTS.network.timeoutMs),
    followRedirects: clampInt(raw.followRedirects, 0, 10, DEFAULTS.network.followRedirects),
  };
}

function normalizeHostList(value) {
  if (!Array.isArray(value)) return [];
  const hosts = [];
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const name = safeName(entry.name, 'host').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 60);
    if (!name || seen.has(name)) continue;
    const kind = ['local', 'ssh', 'winrm', 'serial'].includes(entry.kind) ? entry.kind : 'local';
    const host = {
      name,
      kind,
      address: typeof entry.address === 'string' ? entry.address.trim().slice(0, 255) : '',
      user: typeof entry.user === 'string' ? entry.user.trim().slice(0, 120) : '',
      port: clampInt(entry.port, 0, 65_535, 0),
      tags: Array.isArray(entry.tags)
        ? [...new Set(entry.tags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim().slice(0, 40)).filter(Boolean))]
        : [],
      jump: typeof entry.jump === 'string' ? entry.jump.trim().slice(0, 60) : '',
      proxyCommand: typeof entry.proxyCommand === 'string' ? entry.proxyCommand.slice(0, 500) : '',
    };
    seen.add(name);
    hosts.push(host);
  }
  return hosts;
}

function normalizeStringList(value, max = 200) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const text = entry.trim();
    if (!text || text.length > max) continue;
    out.push(text);
  }
  return [...new Set(out)];
}

function normalizeRunner(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const sandbox = raw.sandbox && typeof raw.sandbox === 'object' && !Array.isArray(raw.sandbox) ? raw.sandbox : {};
  const profile = raw.profile && typeof raw.profile === 'object' && !Array.isArray(raw.profile) ? raw.profile : {};
  let pty = 'auto';
  if (raw.pty === true) pty = 'on';
  else if (raw.pty === false) pty = 'off';
  else if (raw.pty === 'on' || raw.pty === 'off') pty = raw.pty;
  return {
    enabled: raw.enabled !== false,
    maxOutputBytes: clampInt(raw.maxOutputBytes, 64_000, 16_000_000, DEFAULTS.runner.maxOutputBytes),
    defaultTimeoutMs: clampInt(raw.defaultTimeoutMs, 1_000, 3_600_000, DEFAULTS.runner.defaultTimeoutMs),
    maxTimeoutMs: DEFAULTS.runner.maxTimeoutMs,
    signalGraceMs: clampInt(raw.signalGraceMs, 250, 60_000, DEFAULTS.runner.signalGraceMs),
    maxSessions: clampInt(raw.maxSessions, 1, 32, DEFAULTS.runner.maxSessions),
    pty,
    dryRun: Boolean(raw.dryRun),
    redact: raw.redact !== false,
    sandbox: {
      enabled: Boolean(sandbox.enabled),
      maxMemoryMb: clampInt(sandbox.maxMemoryMb, 128, 65_536, DEFAULTS.runner.sandbox.maxMemoryMb),
      maxProcesses: clampInt(sandbox.maxProcesses, 1, 4_096, DEFAULTS.runner.sandbox.maxProcesses),
    },
    profile: {
      allow: normalizeStringList(profile.allow, 400),
      deny: normalizeStringList(profile.deny, 400),
    },
    hosts: normalizeHostList(raw.hosts),
  };
}

function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export class Config {
  constructor({ dataDir = defaultDataDir() } = {}) {
    this.dir = path.resolve(dataDir);
    this.file = path.join(this.dir, 'config.json');
    this.data = { ...DEFAULTS };
    this.overrides = {};
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let raw = {};
    if (fs.existsSync(this.file)) {
      try {
        raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (error) {
        const backup = `${this.file}.broken-${Date.now()}`;
        try {
          fs.copyFileSync(this.file, backup);
        } catch {
          /* best effort */
        }
        raw = {};
      }
    }

    const merged = { ...DEFAULTS, ...raw };
    this.data = {
      ...merged,
      port: clampInt(merged.port, 0, 65535, DEFAULTS.port),
      host: '127.0.0.1',
      token: typeof merged.token === 'string' && merged.token.length >= 24 ? merged.token : newToken(),
      allowedRoots: normalizeRoots(merged.allowedRoots),
      projects: normalizeProjects(merged.projects),
      autoApproveReadOnly: Boolean(merged.autoApproveReadOnly),
      defaultAccess: normalizeDefaultAccess(merged.defaultAccess),
      commandRules: normalizeRules(merged.commandRules),
      protectedPaths: normalizeProtectedPaths(merged.protectedPaths),
      blockCritical: merged.blockCritical === true,
      redactAudit: merged.redactAudit !== false,
      notifications: Boolean(merged.notifications),
      defaultTimeoutMs: clampInt(merged.defaultTimeoutMs, 1_000, DEFAULTS.maxTimeoutMs, DEFAULTS.defaultTimeoutMs),
      maxTimeoutMs: DEFAULTS.maxTimeoutMs,
      approvalTimeoutMs: clampInt(merged.approvalTimeoutMs, 10_000, 1_800_000, DEFAULTS.approvalTimeoutMs),
      maxConcurrent: clampInt(merged.maxConcurrent, 1, 16, DEFAULTS.maxConcurrent),
      maxOutputBytes: clampInt(merged.maxOutputBytes, 64_000, 16_000_000, DEFAULTS.maxOutputBytes),
      maxSessions: clampInt(merged.maxSessions, 1, 24, DEFAULTS.maxSessions),
      maxSessionMs: clampInt(merged.maxSessionMs, 60_000, 604_800_000, DEFAULTS.maxSessionMs),
      sessionIdleTimeoutMs: clampInt(merged.sessionIdleTimeoutMs, 0, 86_400_000, DEFAULTS.sessionIdleTimeoutMs),
      network: normalizeNetwork(merged.network),
      runner: normalizeRunner(merged.runner),
      theme: merged.theme === 'light' ? 'light' : 'dark',
    };
    this.save();
    this.ensureRuntimeDirs();
    return this;
  }

  ensureRuntimeDirs() {
    for (const dir of [this.dir, this.logDir, this.tmpDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    // Clean stale temp directories from previous runs.
    try {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const entry of fs.readdirSync(this.tmpDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(this.tmpDir, entry.name);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      /* best effort */
    }
  }

  get token() { return this.data.token; }
  get port() { return this.overrides.port ?? this.data.port; }
  get host() { return '127.0.0.1'; }
  get allowedRoots() { return this.data.allowedRoots; }
  get projects() { return this.data.projects; }
  get autoApproveReadOnly() { return this.data.autoApproveReadOnly; }
  get defaultAccess() { return this.data.defaultAccess; }
  get commandRules() { return this.data.commandRules; }
  get protectedPaths() { return this.data.protectedPaths; }
  get blockCritical() { return this.data.blockCritical; }
  get redactAudit() { return this.data.redactAudit; }
  get notifications() { return this.overrides.notifications ?? this.data.notifications; }
  get defaultTimeoutMs() { return this.data.defaultTimeoutMs; }
  get maxTimeoutMs() { return this.data.maxTimeoutMs; }
  get approvalTimeoutMs() { return this.data.approvalTimeoutMs; }
  get maxConcurrent() { return this.data.maxConcurrent; }
  get maxOutputBytes() { return this.data.maxOutputBytes; }
  get maxSessions() { return this.data.maxSessions; }
  get maxSessionMs() { return this.data.maxSessionMs; }
  get sessionIdleTimeoutMs() { return this.data.sessionIdleTimeoutMs; }
  get network() { return this.data.network; }
  get runner() { return this.data.runner; }
  get runnerAuditPath() { return path.join(this.dir, 'runner-audit.jsonl'); }
  get runnerSpillDir() { return path.join(this.dir, 'spill'); }
  get runnerSessionDir() { return path.join(this.dir, 'sessions'); }

  get configPath() { return this.file; }
  get logDir() { return path.join(this.dir, 'logs'); }
  get logPath() { return path.join(this.logDir, 'arbiter.log'); }
  get auditPath() { return path.join(this.dir, 'audit.jsonl'); }
  get pidPath() { return path.join(this.dir, 'arbiter.pid'); }
  get tmpDir() { return path.join(this.dir, 'tmp'); }
  get startupLauncherPath() { return path.join(this.dir, 'ArbiterService.vbs'); }

  applyOverrides(patch = {}) {
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${patch.port}`);
      }
      this.overrides.port = port;
    }
    if (patch.notifications !== undefined) this.overrides.notifications = Boolean(patch.notifications);
    if (patch.dataDir) {
      this.dir = path.resolve(patch.dataDir);
      this.file = path.join(this.dir, 'config.json');
      this.load();
    }
    return this;
  }

  publicConfig() {
    return {
      port: this.port,
      host: this.host,
      allowedRoots: this.data.allowedRoots.slice(),
      projects: this.data.projects.map((p) => ({ ...p })),
      autoApproveReadOnly: this.data.autoApproveReadOnly,
      defaultAccess: this.data.defaultAccess,
      commandRules: this.data.commandRules.map((rule) => ({ ...rule })),
      protectedPaths: this.data.protectedPaths.slice(),
      blockCritical: this.data.blockCritical,
      redactAudit: this.data.redactAudit,
      notifications: this.data.notifications,
      defaultTimeoutMs: this.data.defaultTimeoutMs,
      maxConcurrent: this.data.maxConcurrent,
      maxSessions: this.data.maxSessions,
      maxSessionMs: this.data.maxSessionMs,
      sessionIdleTimeoutMs: this.data.sessionIdleTimeoutMs,
      network: {
        ...this.data.network,
        allowHosts: this.data.network.allowHosts.slice(),
      },
      runner: {
        ...this.data.runner,
        sandbox: { ...this.data.runner.sandbox },
        profile: { allow: this.data.runner.profile.allow.slice(), deny: this.data.runner.profile.deny.slice() },
        hosts: this.data.runner.hosts.map((host) => ({ ...host, tags: host.tags.slice() })),
      },
      theme: this.data.theme,
    };
  }

  update(patch = {}) {
    const next = { ...this.data };
    let changed = false;

    if (patch.allowedRoots !== undefined) {
      const roots = normalizeRoots(patch.allowedRoots);
      next.allowedRoots = roots;
      changed = true;
    }
    if (patch.projects !== undefined) {
      next.projects = normalizeProjects(patch.projects);
      changed = true;
    }
    if (patch.autoApproveReadOnly !== undefined) {
      next.autoApproveReadOnly = Boolean(patch.autoApproveReadOnly);
      changed = true;
    }
    if (patch.defaultAccess !== undefined) {
      next.defaultAccess = normalizeDefaultAccess(patch.defaultAccess);
      changed = true;
    }
    if (patch.commandRules !== undefined) {
      next.commandRules = normalizeRules(patch.commandRules);
      changed = true;
    }
    if (patch.protectedPaths !== undefined) {
      next.protectedPaths = normalizeProtectedPaths(patch.protectedPaths);
      changed = true;
    }
    if (patch.blockCritical !== undefined) {
      next.blockCritical = Boolean(patch.blockCritical);
      changed = true;
    }
    if (patch.redactAudit !== undefined) {
      next.redactAudit = Boolean(patch.redactAudit);
      changed = true;
    }
    if (patch.notifications !== undefined) {
      next.notifications = Boolean(patch.notifications);
      changed = true;
    }
    if (patch.defaultTimeoutMs !== undefined) {
      next.defaultTimeoutMs = clampInt(patch.defaultTimeoutMs, 1_000, DEFAULTS.maxTimeoutMs, next.defaultTimeoutMs);
      changed = true;
    }
    if (patch.maxConcurrent !== undefined) {
      next.maxConcurrent = clampInt(patch.maxConcurrent, 1, 16, next.maxConcurrent);
      changed = true;
    }
    if (patch.maxSessions !== undefined) {
      next.maxSessions = clampInt(patch.maxSessions, 1, 24, next.maxSessions);
      changed = true;
    }
    if (patch.maxSessionMs !== undefined) {
      next.maxSessionMs = clampInt(patch.maxSessionMs, 60_000, 604_800_000, next.maxSessionMs);
      changed = true;
    }
    if (patch.sessionIdleTimeoutMs !== undefined) {
      next.sessionIdleTimeoutMs = clampInt(patch.sessionIdleTimeoutMs, 0, 86_400_000, next.sessionIdleTimeoutMs);
      changed = true;
    }
    if (patch.network !== undefined) {
      if (!patch.network || typeof patch.network !== 'object' || Array.isArray(patch.network)) {
        throw new Error('network must be an object');
      }
      next.network = normalizeNetwork({ ...next.network, ...patch.network });
      changed = true;
    }
    if (patch.runner !== undefined) {
      if (!patch.runner || typeof patch.runner !== 'object' || Array.isArray(patch.runner)) {
        throw new Error('runner must be an object');
      }
      const raw = patch.runner;
      next.runner = normalizeRunner({
        ...next.runner,
        ...raw,
        sandbox: raw.sandbox === undefined ? next.runner.sandbox : { ...next.runner.sandbox, ...raw.sandbox },
        profile: raw.profile === undefined ? next.runner.profile : { ...next.runner.profile, ...raw.profile },
        hosts: raw.hosts === undefined ? next.runner.hosts : raw.hosts,
      });
      changed = true;
    }
    if (patch.theme !== undefined) {
      next.theme = patch.theme === 'light' ? 'light' : 'dark';
      changed = true;
    }

    if (changed) {
      this.data = next;
      this.save();
    }
    return { changed, requiresRestart: false, config: this.publicConfig() };
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, this.file);
    } catch {
      fs.rmSync(this.file, { force: true });
      fs.renameSync(tmp, this.file);
    }
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* Windows ACLs are managed by the profile directory. */
    }
  }
}
