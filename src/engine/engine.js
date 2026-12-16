import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { ApprovalManager } from './approvals.js';
import { SessionManager } from './sessions.js';
import { analyzeCommand } from './risk.js';
import { isReadOnlyAllowed, normalizeAccess, READ_ONLY_MESSAGE } from './access.js';
import { commandTouchesProtectedPath, evaluateCommandRules, pathIsProtected } from './rules.js';
import { normalizeFetchSpec, runHttpFetch } from './http-fetch.js';
import { randomId, hashValue } from '../util/id.js';
import { assertInsideRoots, canonicalPath, expandPath } from '../util/paths.js';

const RUNTIMES = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'node', 'python', 'http']);
const RUNTIME_LABEL = {
  powershell: 'PowerShell',
  pwsh: 'PowerShell 7',
  cmd: 'Command Prompt',
  bash: 'Bash',
  node: 'Node.js',
  python: 'Python',
  http: 'HTTP',
};
const MAX_COMMAND_LENGTH = 16_384;
const MAX_STORED_OUTPUT = 512 * 1024;
const MAX_HISTORY = 200;

function text(value, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

function sanitizeSource(source) {
  if (!source || typeof source !== 'object') return {};
  return {
    site: text(source.site, 120),
    url: text(source.url, 500),
    conversationId: text(source.conversationId, 160),
    messageId: text(source.messageId, 160),
  };
}

function classifyHttpRisk(method) {
  const safe = method === 'GET';
  return {
    level: safe ? 'low' : 'medium',
    score: safe ? 10 : 40,
    readOnly: safe,
    reasons: [safe ? 'Read-only HTTP GET request' : 'HTTP request can change remote state'],
    tags: ['network'],
    runtime: 'http',
  };
}

function httpHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'URL';
  }
}

function approvalTitle(runtime, fetchSpec) {
  if (runtime === 'http' && fetchSpec) return `Fetch ${httpHost(fetchSpec.url)}`;
  return `Run ${RUNTIME_LABEL[runtime] || runtime} command`;
}

function approvalHash(payload) {
  return hashValue([
    payload.kind,
    payload.command || '',
    payload.runtime || '',
    payload.cwd || '',
    payload.path || '',
    payload.targetPath || '',
  ]);
}

// "For this session" means this chat, not every future request on the machine.
function sourceScope(source) {
  if (!source || typeof source !== 'object') return '-';
  const site = text(source.site, 120) || '-';
  const conversation = text(source.conversationId, 160) || text(source.url, 500) || '-';
  return `${site}|${conversation}`;
}

const SESSION_ALLOW_MS = 12 * 60 * 60 * 1000;

function wait(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class ExecutionEngine extends EventEmitter {
  constructor({ config, platform, logger, audit }) {
    super();
    this.config = config;
    this.platform = platform;
    this.logger = logger;
    this.audit = audit;
    this.runs = new Map();
    this.pendingByRequest = new Map();
    this.sessionAllows = new Map();
    this.emergency = { engaged: false, since: null, reason: null, by: null };
    this.shuttingDown = false;
    this.startedAt = Date.now();
    this.approvals = new ApprovalManager({
      timeoutMs: config.approvalTimeoutMs,
      onResolved: (result) => this.handleApprovalResolved(result),
    });
    this.sessions = new SessionManager({ config, platform, engine: this, logger, audit });
    this.sessions.on('event', (event) => this.emit('event', event));
    this.history = audit
      .tail(MAX_HISTORY, { historyOnly: true })
      .reverse()
      .map((entry) => ({ ...entry, restored: true }));
  }

  /** Runtime used when a request does not name one (bash on Linux, PowerShell on Windows). */
  defaultRuntime() {
    return this.platform?.defaultRuntime || 'powershell';
  }

  emitEvent(message) {
    this.emit('event', { ts: Date.now(), ...message });
  }

  allowedRoots() {
    const seen = new Set();
    const roots = [];
    for (const value of [...this.config.allowedRoots, ...this.config.projects.map((p) => p.path)]) {
      const canonical = canonicalPath(value);
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(canonical);
    }
    return roots;
  }

  resolveCwd(input) {
    const roots = this.allowedRoots();
    if (!roots.length) throw new Error('No allowed roots are configured');
    const candidate = input ? expandPath(String(input), roots[0]) : roots[0];
    const canonical = canonicalPath(candidate);
    assertInsideRoots(roots, canonical);
    let stat;
    try {
      stat = fs.statSync(canonical);
    } catch {
      throw new Error(`Working directory does not exist: ${canonical}`);
    }
    if (!stat.isDirectory()) throw new Error(`Working directory is not a folder: ${canonical}`);
    return canonical;
  }

  normalizeTimeout(value) {
    const n = Number(value);
    const fallback = this.config.defaultTimeoutMs;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(this.config.maxTimeoutMs, Math.max(1_000, Math.trunc(n)));
  }

  createApproval(payload) {
    const hash = payload.hash || approvalHash(payload);
    const made = this.approvals.create({ ...payload, hash });
    if (payload.requestId) this.pendingByRequest.set(payload.requestId, made.approval.approvalId);

    // Let the requesting client receive exec.queued before the approval card.
    queueMicrotask(() => {
      this.emitEvent({ type: 'approval.request', ...this.publicApproval(made.approval) });
    });

    if (this.config.notifications) {
      const detail = payload.kind === 'exec' || payload.kind === 'session'
        ? `${payload.command || ''}`
        : `${payload.path || ''}${payload.targetPath ? ` -> ${payload.targetPath}` : ''}`;
      const isCritical = payload.risk?.level === 'critical';
      this.platform.notify({
        title: isCritical ? 'CRITICAL: Arbiter needs your approval' : 'Arbiter approval required',
        message: `${isCritical ? 'Dangerous action. ' : ''}${payload.title || 'Action'}: ${detail}`,
      }).catch(() => {});
    }
    return made;
  }

  publicApproval(approval) {
    const { hash, ...rest } = approval;
    return rest;
  }

  approvalHash(payload) {
    return approvalHash(payload);
  }

  sessionAllowKey(payload, hash = approvalHash(payload)) {
    return `${sourceScope(payload.source)}|${hash}`;
  }

  sessionAllowed(payload, hash = approvalHash(payload)) {
    const key = this.sessionAllowKey(payload, hash);
    const at = this.sessionAllows.get(key);
    if (at === undefined) return false;
    if (Date.now() - at > SESSION_ALLOW_MS) {
      this.sessionAllows.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Saved rules and protected paths for one action. Pure lookup: it decides
   * nothing by itself, the callers below apply it in a fixed order.
   */
  policyCheck({ command = null, paths = [] } = {}) {
    const verdict = command ? evaluateCommandRules(this.config.commandRules, command) : { verdict: null, rule: null };
    let protectedHit = null;
    if (command) protectedHit = commandTouchesProtectedPath(command, this.config.protectedPaths);
    if (!protectedHit) {
      protectedHit = paths.filter(Boolean).find((candidate) => pathIsProtected(candidate, this.config.protectedPaths)) || null;
    }
    return { deny: verdict.verdict === 'deny' ? verdict.rule : null, allow: verdict.verdict === 'allow' ? verdict.rule : null, protectedHit };
  }

  async requestApproval(payload) {
    if (this.shuttingDown) {
      return { decision: 'deny', by: 'system', note: 'Service is shutting down', scope: 'once' };
    }
    if (this.emergency.engaged) {
      return { decision: 'deny', by: 'system', note: this.emergency.reason || 'Emergency stop is engaged', scope: 'once' };
    }
    // Access modes apply to every action that asks for approval, not only to
    // commands: file changes and system actions follow the same rules.
    const access = normalizeAccess(payload.access, this.config.defaultAccess);
    const policy = this.policyCheck({ paths: [payload.path, payload.targetPath] });
    if (access === 'read' && !isReadOnlyAllowed(payload.risk)) {
      // Read-only mode refuses anything that is not provably read-only before
      // it can reach an approval card.
      return { decision: 'deny', by: 'policy', note: READ_ONLY_MESSAGE, scope: 'once' };
    }
    const critical = payload.risk?.level === 'critical';
    if (access === 'full' && critical && this.config.blockCritical) {
      return {
        decision: 'deny',
        by: 'policy',
        note: 'Critical-risk actions are blocked by policy even in full access mode.',
        scope: 'once',
      };
    }
    // Full access runs everything without a card EXCEPT critical actions and
    // protected paths: those always stop and wait for a human.
    if (access === 'full' && !policy.protectedHit && !critical) {
      return { decision: 'approve', by: 'full-access', note: 'Full access mode', scope: 'once', auto: true };
    }
    if (access === 'read') {
      return { decision: 'approve', by: 'policy', note: 'Read-only access mode', scope: 'once', auto: true };
    }
    if (policy.protectedHit) {
      payload = { ...payload, risk: { ...payload.risk, reasons: [...(payload.risk?.reasons || []), `Touches protected path ${policy.protectedHit}`] } };
    }
    const hash = approvalHash(payload);
    if (!critical && !policy.protectedHit && this.sessionAllowed(payload, hash)) {
      return { decision: 'approve', by: 'session', note: 'Approved for this session', scope: 'session', auto: true };
    }
    const made = this.createApproval({ ...payload, hash });
    return made.promise;
  }

  handleApprovalResolved(result) {
    const approval = result.approval || {};
    if (approval.requestId) this.pendingByRequest.delete(approval.requestId);
    if (result.decision === 'approve' && result.scope === 'session' && approval.hash) {
      this.sessionAllows.set(this.sessionAllowKey(approval, approval.hash), Date.now());
    }
    this.emitEvent({
      type: 'approval.resolved',
      approvalId: result.approvalId,
      requestId: approval.requestId || null,
      kind: approval.kind || null,
      decision: result.decision,
      by: result.by,
      scope: result.scope,
      note: result.note || '',
      at: result.at,
    });
    this.audit.append({
      event: 'approval.resolved',
      approvalId: result.approvalId,
      requestId: approval.requestId || null,
      kind: approval.kind || null,
      decision: result.decision,
      by: result.by,
      scope: result.scope,
      note: result.note || '',
    });
  }

  decideApproval(approvalId, decision, by = 'unknown', scope = 'once', note = '') {
    if (!this.approvals.get(approvalId)) return null;
    const normalized = decision === 'approve' ? 'approve' : 'deny';
    const forced = this.emergency.engaged ? 'deny' : normalized;
    return this.approvals.decide(approvalId, forced, by, {
      scope,
      note: this.emergency.engaged ? 'Emergency stop is engaged' : note,
    });
  }

  async submitExec(input = {}, client = {}) {
    const requestId = text(input.requestId, 120) || randomId('req');
    const deny = (reason, message) => ({
      ack: { type: 'exec.denied', requestId, reason, ...(message ? { message } : {}) },
      completion: Promise.resolve({ status: 'denied', reason, message }),
    });

    if (this.shuttingDown) return deny('shutting-down', 'Service is shutting down');
    if (this.emergency.engaged) return deny('emergency-stop', this.emergency.reason || 'Emergency stop is engaged');
    if (this.runs.has(requestId)) return deny('invalid', 'A command with this request id is already running');
    if (this.pendingByRequest.has(requestId)) return deny('invalid', 'This request is already waiting for approval');
    if (this.runs.size >= this.config.maxConcurrent) {
      return deny('busy', `Maximum ${this.config.maxConcurrent} concurrent commands reached`);
    }

    const runtime = String(input.runtime || this.defaultRuntime() || '').toLowerCase();
    if (!runtime) return deny('invalid', 'No command runtime is available on this machine');
    if (!RUNTIMES.has(runtime)) return deny('invalid', `Unsupported runtime: ${runtime}`);
    // HTTP fetch is built into Node, so it does not depend on a shell probe.
    if (runtime !== 'http' && !this.platform.capabilities.includes(runtime)) {
      return deny('invalid', `${RUNTIME_LABEL[runtime] || runtime} is not available on this machine`);
    }
    const access = normalizeAccess(input.access, this.config.defaultAccess);

    const rawCommand = typeof input.command === 'string' ? input.command.trim() : '';
    let command = rawCommand;
    let fetchSpec = null;
    if (runtime === 'http') {
      const normalized = normalizeFetchSpec(input.fetch, rawCommand);
      if (!normalized.ok) return deny('invalid', normalized.error);
      fetchSpec = normalized.spec;
      command = `${fetchSpec.method} ${fetchSpec.url}`;
    }
    if (!command) return deny('invalid', 'Command is empty');
    if (command.length > MAX_COMMAND_LENGTH) {
      return deny('invalid', `Command is longer than ${MAX_COMMAND_LENGTH} characters`);
    }

    let cwd;
    if (runtime === 'http') {
      // A fetch does not need a working directory; show the first configured
      // root without requiring it to exist on disk.
      cwd = this.allowedRoots()[0] || process.cwd();
    } else {
      try {
        cwd = this.resolveCwd(input.cwd);
      } catch (error) {
        return deny('invalid', error.message);
      }
    }

    const timeoutMs = this.normalizeTimeout(input.timeoutMs);
    const reason = text(input.reason, 500);
    const source = sanitizeSource(input.source);
    const risk = runtime === 'http' ? classifyHttpRisk(fetchSpec.method) : analyzeCommand(command, runtime);

    // Your saved rules and protected paths come first: a deny rule beats every
    // access mode, and a protected path always needs a human.
    const policy = this.policyCheck({ command: runtime === 'http' ? null : command });
    if (policy.deny) {
      this.audit.append({
        event: 'exec.denied', requestId, runtime, command, cwd, risk,
        reason: 'rule', by: 'policy', rule: policy.deny, source, access,
      });
      return deny('rule', `Blocked by your rule "${policy.deny.pattern}". Change it in the control panel under Settings > Rules.`);
    }
    if (policy.protectedHit && access === 'read') {
      this.audit.append({
        event: 'exec.denied', requestId, runtime, command, cwd, risk,
        reason: 'protected-path', by: 'policy', source, access,
      });
      return deny('protected-path', `This command touches ${policy.protectedHit}, a protected path. Switch to Ask mode to review it.`);
    }

    // Read-only mode is an explicit request-level promise: anything that is
    // not provably read-only is refused before it can reach an approval card.
    if (access === 'read' && !isReadOnlyAllowed(risk)) {
      this.audit.append({
        event: 'exec.denied',
        requestId,
        runtime,
        command,
        cwd,
        risk,
        reason: 'read-only',
        by: 'policy',
        source,
        access,
      });
      return deny('read-only', READ_ONLY_MESSAGE);
    }

    const critical = risk.level === 'critical';
    if (this.config.blockCritical && critical) {
      this.audit.append({
        event: 'exec.blocked',
        requestId,
        runtime,
        command,
        cwd,
        risk,
        reason: 'blocked-critical',
        by: 'policy',
        source,
        access,
      });
      return deny(
        'blocked-critical',
        'Critical-risk commands are blocked by your "Block critical commands" setting.',
      );
    }
    const spec = {
      requestId,
      runtime,
      command,
      cwd,
      timeoutMs,
      reason,
      source,
      risk,
      access,
      tool: runtime === 'http' ? 'http.fetch' : null,
      fetch: fetchSpec,
      client: { role: text(client.role, 32), clientId: text(client.clientId, 120) },
      approvalId: null,
      approvedBy: null,
    };

    this.audit.append({
      event: 'exec.requested',
      requestId,
      runtime,
      command,
      cwd,
      risk,
      source,
      access,
      tool: spec.tool,
      client: spec.client,
    });

    const approvalPayload = {
      requestId,
      kind: 'exec',
      title: approvalTitle(runtime, fetchSpec),
      command,
      runtime,
      cwd,
      reason,
      source,
      risk,
      access,
      tool: spec.tool,
      client: spec.client,
    };
    const hash = approvalHash(approvalPayload);

    if (access === 'read') {
      this.audit.append({
        event: 'exec.auto_approved',
        requestId,
        runtime,
        reason: 'Read-only access mode',
        risk,
        access,
      });
      const completion = this.startRun({ ...spec, approvedBy: 'policy' });
      return {
        ack: { type: 'exec.queued', requestId, approvalId: null, status: 'approved' },
        completion,
      };
    }

    if (access === 'full' && critical) {
      // Full access trusts the AI with everything except really dangerous
      // commands: those stop here, are flagged on the card and notify you.
      approvalPayload.risk = {
        ...risk,
        reasons: [...(risk.reasons || []), 'Critical command: Full access still needs your approval for this one'],
      };
    }

    if (access === 'full' && !policy.protectedHit && !critical) {
      this.audit.append({
        event: 'exec.auto_approved',
        requestId,
        runtime,
        reason: 'Full access mode',
        risk,
        access,
      });
      const completion = this.startRun({ ...spec, approvedBy: 'full-access' });
      return {
        ack: { type: 'exec.queued', requestId, approvalId: null, status: 'approved' },
        completion,
      };
    }

    const allowedByRule = Boolean(policy.allow) && !policy.protectedHit && !critical;
    const allowedBySession = !policy.protectedHit && !critical && this.sessionAllowed(approvalPayload, hash);
    const allowedByPolicy = !policy.protectedHit && !critical && this.config.autoApproveReadOnly && isReadOnlyAllowed(risk);
    const needsApproval = !allowedByRule && !allowedBySession && !allowedByPolicy;
    if (policy.protectedHit) approvalPayload.risk = { ...risk, reasons: [...(risk.reasons || []), `Touches protected path ${policy.protectedHit}`] };

    if (needsApproval) {
      const made = this.createApproval({ ...approvalPayload, hash });
      spec.approvalId = made.approval.approvalId;
      const completion = made.promise.then(async (result) => {
        if (result.decision !== 'approve') {
          const deniedReason = this.emergency.engaged
            ? 'emergency-stop'
            : result.decision === 'timeout'
              ? 'approval-timeout'
              : 'denied-by-user';
          this.recordDenied(spec, deniedReason, result);
          return { status: 'denied', reason: deniedReason };
        }
        spec.approvedBy = result.by;
        spec.approvalId = made.approval.approvalId;
        return this.startRun(spec);
      });
      return {
        ack: {
          type: 'exec.queued',
          requestId,
          approvalId: made.approval.approvalId,
          status: 'pending_approval',
        },
        completion,
      };
    }

    const approvedBy = allowedByRule ? 'rule' : allowedBySession ? 'session' : 'policy';
    this.audit.append({
      event: 'exec.auto_approved',
      requestId,
      runtime,
      reason: allowedByRule
        ? `Allowed by your rule "${policy.allow.pattern}"`
        : allowedBySession
          ? 'Exact command approved for this session'
          : 'Read-only command approved by policy',
      risk,
      access,
    });
    const completion = this.startRun({ ...spec, approvedBy });
    return {
      ack: { type: 'exec.queued', requestId, approvalId: null, status: 'approved' },
      completion,
    };
  }

  startRun(spec) {
    return new Promise((resolve) => {
      if (this.shuttingDown) {
        this.emitEvent({ type: 'exec.denied', requestId: spec.requestId, reason: 'shutting-down' });
        resolve({ status: 'denied', reason: 'shutting-down' });
        return;
      }
      if (this.emergency.engaged) {
        this.emitEvent({ type: 'exec.denied', requestId: spec.requestId, reason: 'emergency-stop' });
        resolve({ status: 'denied', reason: 'emergency-stop' });
        return;
      }
      if (this.runs.size >= this.config.maxConcurrent) {
        this.emitEvent({ type: 'exec.denied', requestId: spec.requestId, reason: 'busy' });
        this.recordDenied(spec, 'busy', { by: 'system' });
        resolve({ status: 'denied', reason: 'busy' });
        return;
      }

      if (spec.runtime === 'http') {
        this.startHttpRun(spec, resolve);
        return;
      }

      let descriptor;
      try {
        descriptor = this.platform.buildSpawn(spec.runtime, spec.command, { cwd: spec.cwd });
      } catch (error) {
        this.emitEvent({ type: 'exec.error', requestId: spec.requestId, message: error.message });
        this.recordDenied(spec, 'spawn-failed', { by: 'system', note: error.message });
        resolve({ status: 'error', message: error.message });
        return;
      }

      let child;
      try {
        child = spawn(descriptor.file, descriptor.args, this.platform.spawnOptions(spec.cwd));
      } catch (error) {
        descriptor.cleanup?.();
        this.emitEvent({ type: 'exec.error', requestId: spec.requestId, message: error.message });
        this.recordDenied(spec, 'spawn-failed', { by: 'system', note: error.message });
        resolve({ status: 'error', message: error.message });
        return;
      }

      const run = {
        ...spec,
        pid: child.pid ?? null,
        child,
        startedAt: Date.now(),
        seq: 0,
        outputBytes: 0,
        stdoutBytes: 0,
        stderrBytes: 0,
        stdout: [],
        stderr: [],
        truncated: false,
        killReason: null,
        finished: false,
        cleanup: descriptor.cleanup,
        timer: null,
      };
      this.runs.set(spec.requestId, run);

      const finish = (result = {}) => this.finishRun(spec, run, result, resolve);

      const onData = (streamName) => (chunk) => {
        if (run.finished) return;
        const chunkText = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (!chunkText) return;
        run.seq += 1;
        if (run.truncated) return;
        const bytes = Buffer.byteLength(chunkText, 'utf8');
        if (run.outputBytes + bytes > this.config.maxOutputBytes) {
          run.truncated = true;
          this.emitEvent({
            type: 'exec.output',
            requestId: spec.requestId,
            stream: 'stderr',
            seq: run.seq,
            data: '\n[Arbiter: output limit reached; further output is hidden]\n',
            notice: true,
          });
          return;
        }
        run.outputBytes += bytes;
        if (streamName === 'stdout') {
          const room = MAX_STORED_OUTPUT - run.stdoutBytes;
          if (room > 0) {
            const stored = chunkText.slice(0, room);
            run.stdout.push(stored);
            run.stdoutBytes += Buffer.byteLength(stored, 'utf8');
          }
        } else {
          const room = MAX_STORED_OUTPUT - run.stderrBytes;
          if (room > 0) {
            const stored = chunkText.slice(0, room);
            run.stderr.push(stored);
            run.stderrBytes += Buffer.byteLength(stored, 'utf8');
          }
        }
        this.emitEvent({
          type: 'exec.output',
          requestId: spec.requestId,
          stream: streamName,
          seq: run.seq,
          data: chunkText,
        });
      };

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', onData('stdout'));
      child.stderr?.on('data', onData('stderr'));

      child.once('spawn', () => {
        run.pid = child.pid ?? run.pid;
        this.emitEvent({
          type: 'exec.started',
          requestId: spec.requestId,
          pid: run.pid,
          startedAt: run.startedAt,
          runtime: spec.runtime,
          access: spec.access,
          tool: spec.tool || null,
        });
        run.timer = setTimeout(() => {
          if (run.finished || run.killReason) return;
          run.killReason = 'timeout';
          this.logger?.warn('command timed out', { requestId: spec.requestId, pid: run.pid });
          this.platform.killTree(run.pid, child);
        }, spec.timeoutMs);
        run.timer.unref?.();
      });

      child.once('error', (error) => {
        this.emitEvent({ type: 'exec.error', requestId: spec.requestId, message: error.message });
        finish({ code: null, signal: null, error: error.message });
      });

      child.once('close', (code, signal) => {
        finish({ code, signal });
      });
    });
  }

  finishRun(spec, run, result, resolve) {
    if (run.finished) return;
    run.finished = true;
    if (run.timer) clearTimeout(run.timer);
    run.cleanup?.();
    this.runs.delete(spec.requestId);
    const durationMs = Date.now() - run.startedAt;
    const code = result.code ?? null;
    const timedOut = run.killReason === 'timeout';
    const cancelled = run.killReason === 'cancel' || run.killReason === 'emergency';
    const exit = {
      type: 'exec.exit',
      requestId: spec.requestId,
      code,
      signal: result.signal ?? null,
      timedOut,
      cancelled,
      durationMs,
      truncated: run.truncated,
      pid: run.pid,
      runtime: spec.runtime,
      access: spec.access,
      tool: spec.tool || null,
      error: result.error || null,
    };
    this.emitEvent(exit);

    const status = result.error
      ? 'error'
      : timedOut
        ? 'timed-out'
        : cancelled
          ? 'cancelled'
          : code === 0
            ? 'success'
            : 'failed';

    const historyEntry = {
      id: spec.requestId,
      ts: Date.now(),
      kind: 'exec',
      title: `${RUNTIME_LABEL[spec.runtime] || spec.runtime} command`,
      command: spec.command,
      cwd: spec.cwd,
      runtime: spec.runtime,
      access: spec.access,
      tool: spec.tool || null,
      risk: spec.risk.level,
      decision: 'approved',
      by: spec.approvedBy || 'unknown',
      status,
      exitCode: code,
      durationMs,
      truncated: run.truncated,
      timedOut,
      cancelled,
      reason: spec.reason,
      source: spec.source,
    };
    this.pushHistory(historyEntry);
    this.audit.append({
      event: 'exec.finished',
      history: true,
      ...historyEntry,
      error: result.error || null,
    });

    if (this.config.notifications && durationMs > 15_000 && !cancelled) {
      const label = RUNTIME_LABEL[spec.runtime] || spec.runtime;
      this.platform.notify({
        title: status === 'success' ? 'Arbiter command finished' : 'Arbiter command failed',
        message: `${label} exited with ${code ?? 'unknown'} after ${Math.round(durationMs / 1000)}s`,
      }).catch(() => {});
    }

    resolve({
      status: 'exited',
      code,
      signal: result.signal ?? null,
      timedOut,
      cancelled,
      durationMs,
      truncated: run.truncated,
      pid: run.pid,
      stdout: run.stdout.join(''),
      stderr: run.stderr.join(''),
      error: result.error || null,
    });
  }

  /**
   * HTTP runs share the normal run lifecycle (started/output/exit, cancel,
   * timeout, emergency stop) without spawning a child process.
   */
  startHttpRun(spec, resolve) {
    if (this.shuttingDown) {
      this.emitEvent({ type: 'exec.denied', requestId: spec.requestId, reason: 'shutting-down' });
      resolve({ status: 'denied', reason: 'shutting-down' });
      return;
    }
    if (this.emergency.engaged) {
      this.emitEvent({ type: 'exec.denied', requestId: spec.requestId, reason: 'emergency-stop' });
      resolve({ status: 'denied', reason: 'emergency-stop' });
      return;
    }
    if (this.runs.size >= this.config.maxConcurrent) {
      this.emitEvent({ type: 'exec.denied', requestId: spec.requestId, reason: 'busy' });
      this.recordDenied(spec, 'busy', { by: 'system' });
      resolve({ status: 'denied', reason: 'busy' });
      return;
    }

    const network = this.config.network || {
      allowHosts: [],
      maxBytes: 524_288,
      timeoutMs: 20_000,
      followRedirects: 3,
    };
    const effectiveTimeoutMs = Math.max(1, Math.min(spec.timeoutMs, network.timeoutMs));
    const abort = new AbortController();
    const run = {
      ...spec,
      pid: null,
      child: null,
      abort,
      startedAt: Date.now(),
      seq: 0,
      outputBytes: 0,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdout: [],
      stderr: [],
      truncated: false,
      killReason: null,
      finished: false,
      cleanup: null,
      timer: null,
    };
    this.runs.set(spec.requestId, run);

    this.emitEvent({
      type: 'exec.started',
      requestId: spec.requestId,
      pid: null,
      startedAt: run.startedAt,
      runtime: spec.runtime,
      access: spec.access,
      tool: spec.tool || null,
    });

    run.timer = setTimeout(() => {
      if (run.finished || run.killReason) return;
      run.killReason = 'timeout';
      this.logger?.warn('http fetch timed out', { requestId: spec.requestId });
      try { abort.abort(new Error('Request timed out')); } catch { /* best effort */ }
    }, effectiveTimeoutMs);
    run.timer.unref?.();

    this.runHttpTask(spec, { signal: abort.signal, timeoutMs: effectiveTimeoutMs + 1_000 })
      .then((result) => {
        if (run.finished) return;
        if (run.killReason) {
          this.finishRun(spec, run, { code: null, signal: null, error: null }, resolve);
          return;
        }
        const stdout = this.httpStdout(result);
        const stderr = result.ok
          ? ''
          : result.error
            || (result.status != null ? `HTTP ${result.status} ${result.statusText || ''}`.trim() : 'Fetch failed');
        this.appendHttpOutput(run, 'stdout', stdout);
        this.appendHttpOutput(run, 'stderr', stderr);
        run.truncated = run.truncated || Boolean(result.truncated);
        this.finishRun(spec, run, {
          code: result.ok ? 0 : 1,
          signal: null,
          error: result.error || null,
        }, resolve);
      })
      .catch((error) => {
        if (run.finished) return;
        const abortReason = run.killReason;
        this.finishRun(spec, run, {
          code: null,
          signal: null,
          error: abortReason ? null : error.message,
        }, resolve);
      });
  }

  runHttpTask(spec, { signal, timeoutMs }) {
    const network = this.config.network || {};
    return runHttpFetch(spec.fetch, {
      allowHosts: network.allowHosts,
      maxBytes: network.maxBytes,
      timeoutMs,
      followRedirects: network.followRedirects,
      signal,
    });
  }

  httpStdout(result) {
    if (result.status == null) return '';
    const lines = [`HTTP ${result.status} ${result.statusText || ''}`.trimEnd()];
    for (const [name, value] of Object.entries(result.headers || {})) {
      lines.push(`${name}: ${value}`);
    }
    const head = lines.join('\n');
    return result.body ? `${head}\n\n${result.body}` : `${head}\n`;
  }

  appendHttpOutput(run, stream, data) {
    if (!data) return;
    const chunkText = String(data);
    const bytes = Buffer.byteLength(chunkText, 'utf8');
    run.seq += 1;
    if (run.outputBytes + bytes > this.config.maxOutputBytes) {
      run.truncated = true;
      this.emitEvent({
        type: 'exec.output',
        requestId: run.requestId,
        stream: 'stderr',
        seq: run.seq,
        data: '\n[Arbiter: output limit reached; further output is hidden]\n',
        notice: true,
      });
      return;
    }
    run.outputBytes += bytes;
    if (stream === 'stdout') {
      run.stdout.push(chunkText);
      run.stdoutBytes += bytes;
    } else {
      run.stderr.push(chunkText);
      run.stderrBytes += bytes;
    }
    this.emitEvent({
      type: 'exec.output',
      requestId: run.requestId,
      stream,
      seq: run.seq,
      data: chunkText,
    });
  }

  submitSessionStart(input = {}, client = {}) {
    return this.sessions.start(input, client);
  }

  sessionWrite(sessionId, data, options = {}) {
    return this.sessions.write(sessionId, data, options);
  }

  sessionStop(sessionId, by = 'user', reason = 'Stopped by user') {
    return this.sessions.stop(sessionId, by, reason);
  }

  listSessions() {
    return this.sessions.list();
  }

  sessionOutput(sessionId, limit) {
    return this.sessions.output(sessionId, limit);
  }

  cancel(requestId, by = 'unknown') {
    const id = text(requestId, 120);
    const run = this.runs.get(id);
    if (run) {
      if (!run.killReason) run.killReason = 'cancel';
      try { run.abort?.abort(new Error('Cancelled')); } catch { /* best effort */ }
      this.platform.killTree(run.pid, run.child);
      this.emitEvent({ type: 'exec.cancelling', requestId: id, by });
      this.audit.append({ event: 'exec.cancelled', requestId: id, by });
      return { ok: true, status: 'cancelling' };
    }
    const approvalId = this.pendingByRequest.get(id);
    if (approvalId) {
      this.approvals.decide(approvalId, 'deny', by, { note: 'Cancelled before execution' });
      return { ok: true, status: 'approval-cancelled' };
    }
    return { ok: false, reason: 'not-found' };
  }

  recordDenied(spec, reason, result = {}) {
    const entry = {
      id: spec.requestId,
      ts: Date.now(),
      kind: 'exec',
      title: `${RUNTIME_LABEL[spec.runtime] || spec.runtime} command`,
      command: spec.command,
      cwd: spec.cwd,
      runtime: spec.runtime,
      access: spec.access,
      tool: spec.tool || null,
      risk: spec.risk.level,
      decision: 'denied',
      by: result.by || 'system',
      status: reason === 'denied-by-user' ? 'denied' : 'blocked',
      reason,
      note: result.note || '',
      source: spec.source,
    };
    this.pushHistory(entry);
    this.audit.append({ event: 'exec.denied', history: true, ...entry });
    this.emitEvent({
      type: 'exec.denied',
      requestId: spec.requestId,
      reason,
      message: result.note || undefined,
    });
  }

  pushHistory(entry) {
    this.history.unshift(entry);
    if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY;
  }

  getRecent(limit = 50) {
    const n = Math.max(1, Math.min(MAX_HISTORY, Number(limit) || 50));
    return this.history.slice(0, n);
  }

  listRuns() {
    const now = Date.now();
    return [...this.runs.values()].map((run) => ({
      requestId: run.requestId,
      runtime: run.runtime,
      command: run.command,
      cwd: run.cwd,
      access: run.access,
      tool: run.tool || null,
      pid: run.pid,
      startedAt: run.startedAt,
      elapsedMs: now - run.startedAt,
      risk: run.risk.level,
      reason: run.reason,
      source: run.source,
      stdout: run.stdout.join('').slice(-8_000),
      stderr: run.stderr.join('').slice(-8_000),
      truncated: run.truncated,
    }));
  }

  listApprovals() {
    return this.approvals.list().map((approval) => this.publicApproval(approval));
  }

  setEmergency(engage, reason = '', by = 'unknown') {
    if (engage) {
      this.emergency = {
        engaged: true,
        since: this.emergency.engaged ? this.emergency.since : Date.now(),
        reason: text(reason, 300) || 'Emergency stop',
        by,
      };
      this.emitEvent({ type: 'emergency.state', ...this.emergency });
      for (const run of this.runs.values()) {
        if (!run.killReason) run.killReason = 'emergency';
        try { run.abort?.abort(new Error('Emergency stop is engaged')); } catch { /* best effort */ }
        this.platform.killTree(run.pid, run.child);
      }
      this.sessions.stopAll('Emergency stop is engaged', 'system');
      this.approvals.denyAll('Emergency stop is engaged', 'system');
      this.audit.append({ event: 'emergency.engaged', reason: this.emergency.reason, by });
      this.logger?.warn('emergency stop engaged', { reason: this.emergency.reason, by });
    } else {
      this.emergency = { engaged: false, since: null, reason: null, by };
      this.emitEvent({ type: 'emergency.state', ...this.emergency });
      this.audit.append({ event: 'emergency.reset', by });
      this.logger?.info('emergency stop reset', { by });
    }
    return this.emergency;
  }

  getEmergencyState() {
    return { ...this.emergency };
  }

  stats() {
    return {
      uptimeMs: Date.now() - this.startedAt,
      running: this.runs.size,
      terminals: this.sessions.sessions.size,
      pendingApprovals: this.approvals.pending.size,
      emergency: { ...this.emergency },
      totalHistory: this.history.length,
    };
  }

  async shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    for (const run of this.runs.values()) {
      if (!run.killReason) run.killReason = 'shutdown';
      try { run.abort?.abort(new Error('Service is shutting down')); } catch { /* best effort */ }
      this.platform.killTree(run.pid, run.child);
    }
    this.sessions.shutdown();
    this.approvals.shutdown();
    const deadline = Date.now() + 2_500;
    while (this.runs.size > 0 && Date.now() < deadline) {
      await wait(100);
    }
  }
}
