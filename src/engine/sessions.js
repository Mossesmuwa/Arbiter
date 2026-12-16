import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { analyzeCommand } from './risk.js';
import { normalizeAccess } from './access.js';
import { randomId } from '../util/id.js';

const RUNTIMES = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'node', 'python']);
const RUNTIME_LABEL = {
  powershell: 'PowerShell',
  pwsh: 'PowerShell 7',
  cmd: 'Command Prompt',
  bash: 'Bash',
  node: 'Node.js',
  python: 'Python',
};
const MAX_COMMAND_LENGTH = 16_384;
const MAX_WRITE_LENGTH = 64 * 1024;
const READ_ONLY_SESSION_MESSAGE = 'Read-only mode blocks terminal sessions because a terminal can change your PC.';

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

/**
 * Long-lived terminal sessions.
 *
 * A session is deliberately simpler than a full ConPTY: stdin, stdout, stderr
 * and a process tree. That is enough for dev servers, REPLs, watchers and
 * multi-step build flows, and it keeps Arbiter dependency-free.
 */
export class SessionManager extends EventEmitter {
  constructor({ config, platform, engine, logger, audit }) {
    super();
    this.config = config;
    this.platform = platform;
    this.engine = engine;
    this.logger = logger;
    this.audit = audit;
    this.sessions = new Map();
    this.shuttingDown = false;
  }

  emitEvent(message) {
    this.emit('event', { ts: Date.now(), ...message });
  }

  label(runtime) {
    return RUNTIME_LABEL[runtime] || runtime;
  }

  resolveCwd(input) {
    return this.engine.resolveCwd(input);
  }

  list() {
    const now = Date.now();
    return [...this.sessions.values()]
      .filter((session) => !session.finished)
      .map((session) => ({
        sessionId: session.sessionId,
        title: session.title,
        runtime: session.runtime,
        command: session.command,
        cwd: session.cwd,
        pid: session.pid,
        startedAt: session.startedAt,
        elapsedMs: now - session.startedAt,
        lastActivityAt: session.lastActivityAt,
        idleMs: now - session.lastActivityAt,
        status: session.status,
        risk: session.risk.level,
        source: session.source,
        access: session.access,
        outputBytes: session.outputBytes,
        truncated: session.truncated,
      }));
  }

  get(sessionId) {
    return this.sessions.get(text(sessionId, 120)) || null;
  }

  output(sessionId, limit = 32 * 1024) {
    const session = this.get(sessionId);
    if (!session) return null;
    const max = Math.max(1_024, Math.min(512 * 1024, Number(limit) || 32 * 1024));
    return {
      sessionId: session.sessionId,
      status: session.status,
      stdout: session.stdout.join('').slice(-max),
      stderr: session.stderr.join('').slice(-max),
      truncated: session.truncated,
      outputBytes: session.outputBytes,
    };
  }

  async start(input = {}, client = {}) {
    const requestId = text(input.requestId, 120) || randomId('sessionreq');
    const deny = (reason, message) => ({
      ack: { type: 'session.denied', requestId, reason, ...(message ? { message } : {}) },
      completion: Promise.resolve({ status: 'denied', reason, message }),
    });

    if (this.shuttingDown) return deny('shutting-down', 'Service is shutting down');
    if (this.engine.emergency.engaged) {
      return deny('emergency-stop', this.engine.emergency.reason || 'Emergency stop is engaged');
    }
    if (this.sessions.size >= this.config.maxSessions) {
      return deny('busy', `Maximum ${this.config.maxSessions} live terminals reached. Stop one first.`);
    }

    const runtime = String(input.runtime || this.platform.defaultRuntime || 'powershell').toLowerCase();
    if (!RUNTIMES.has(runtime)) return deny('invalid', `Unsupported runtime: ${runtime}`);
    if (!this.platform.capabilities.includes(runtime)) {
      return deny('invalid', `${this.label(runtime)} is not available on this machine`);
    }
    const access = normalizeAccess(input.access, this.config.defaultAccess);
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command) return deny('invalid', 'Command is empty');
    if (command.length > MAX_COMMAND_LENGTH) {
      return deny('invalid', `Command is longer than ${MAX_COMMAND_LENGTH} characters`);
    }

    let cwd;
    try {
      cwd = this.resolveCwd(input.cwd);
    } catch (error) {
      return deny('invalid', error.message);
    }

    const risk = analyzeCommand(command, runtime);

    const policy = this.engine.policyCheck({ command });
    if (policy.deny) {
      this.audit.append({
        event: 'session.denied', requestId, runtime, command, reason: 'rule', by: 'policy', rule: policy.deny, access,
      });
      return deny('rule', `Blocked by your rule "${policy.deny.pattern}". Change it in the control panel under Settings > Rules.`);
    }

    // A terminal can always mutate the machine, so read-only mode refuses all
    // sessions regardless of the initial command.
    if (access === 'read') {
      this.audit.append({
        event: 'session.denied',
        requestId,
        runtime,
        command,
        reason: 'read-only',
        by: 'policy',
        access,
      });
      return deny('read-only', READ_ONLY_SESSION_MESSAGE);
    }

    const critical = risk.level === 'critical';
    if (this.config.blockCritical && critical) {
      this.audit.append({
        event: 'session.blocked',
        requestId,
        runtime,
        command,
        cwd,
        risk,
        reason: 'blocked-critical',
        by: 'policy',
        access,
      });
      return deny(
        'blocked-critical',
        'Critical-risk commands are blocked by your "Block critical commands" setting.',
      );
    }

    const source = sanitizeSource(input.source);
    const title = text(input.title, 120) || `${this.label(runtime)} terminal`;
    const payload = {
      requestId,
      kind: 'session',
      title: `Start ${title}`,
      command,
      runtime,
      cwd,
      reason: text(input.reason, 500),
      source,
      risk,
      access,
      client: { role: text(client.role, 32), clientId: text(client.clientId, 120) },
    };

    this.audit.append({
      event: 'session.requested',
      requestId,
      runtime,
      command,
      cwd,
      risk,
      source,
      access,
      client: payload.client,
    });

    if (access === 'full' && critical) {
      payload.risk = {
        ...risk,
        reasons: [...(risk.reasons || []), 'Critical command: Full access still needs your approval for this one'],
      };
    }

    if (access === 'full' && !policy.protectedHit && !critical) {
      this.audit.append({
        event: 'session.auto_approved',
        requestId,
        runtime,
        command,
        cwd,
        risk,
        reason: 'Full access mode',
        by: 'policy',
        access,
      });
      const completion = Promise.resolve(
        this.spawnSession({ ...payload, approvalId: null, approvedBy: 'full-access' }),
      );
      return {
        ack: { type: 'session.queued', requestId, approvalId: null, status: 'approved' },
        completion,
      };
    }

    if (policy.protectedHit) {
      payload.risk = { ...risk, reasons: [...(risk.reasons || []), `Touches protected path ${policy.protectedHit}`] };
    }
    const made = this.engine.createApproval(payload);
    const completion = made.promise.then((decision) => {
      if (decision.decision !== 'approve') {
        const reason = this.engine.emergency.engaged
          ? 'emergency-stop'
          : decision.decision === 'timeout'
            ? 'approval-timeout'
            : 'denied-by-user';
        this.audit.append({
          event: 'session.denied',
          requestId,
          command,
          reason,
          by: decision.by,
        });
        this.emitEvent({ type: 'session.denied', requestId, reason, message: decision.note || undefined });
        return { status: 'denied', reason };
      }
      return this.spawnSession({ ...payload, approvalId: made.approval.approvalId, approvedBy: decision.by });
    });

    return {
      ack: {
        type: 'session.queued',
        requestId,
        approvalId: made.approval.approvalId,
        status: 'pending_approval',
      },
      completion,
    };
  }

  spawnSession(spec) {
    if (this.engine.emergency.engaged) {
      return { status: 'denied', reason: 'emergency-stop' };
    }
    if (this.sessions.size >= this.config.maxSessions) {
      return { status: 'denied', reason: 'busy' };
    }

    let descriptor;
    try {
      descriptor = this.platform.buildPersistent(spec.runtime, { cwd: spec.cwd });
      const child = spawn(descriptor.file, descriptor.args, this.platform.spawnOptions(spec.cwd, { stdin: true }));
      const sessionId = randomId('term');
      const session = {
        sessionId,
        requestId: spec.requestId,
        title: spec.title,
        runtime: spec.runtime,
        command: spec.command,
        cwd: spec.cwd,
        reason: spec.reason,
        source: spec.source,
        risk: spec.risk,
        access: spec.access,
        approvalId: spec.approvalId,
        approvedBy: spec.approvedBy,
        pid: child.pid ?? null,
        child,
        status: 'running',
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        seq: 0,
        outputBytes: 0,
        truncated: false,
        stdout: [],
        stderr: [],
        bytes: 0,
        finished: false,
        cleanup: descriptor.cleanup,
        timers: [],
      };
      this.sessions.set(sessionId, session);

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk) => this.appendOutput(session, 'stdout', chunk));
      child.stderr?.on('data', (chunk) => this.appendOutput(session, 'stderr', chunk));

      child.once('error', (error) => {
        this.finish(session, { code: null, error: error.message });
      });
      child.once('close', (code, signal) => {
        this.finish(session, { code, signal });
      });

      if (spec.runtime === 'powershell' || spec.runtime === 'pwsh') {
        // A quiet prompt makes streamed output far easier for the model to read.
        this.writeTo(session, "function prompt { '' }; $OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8", {
          newline: true,
          echo: false,
        });
      }

      // A persistent terminal is started with an initial command: execute it as
      // the first stdin line so dev servers, REPLs and watchers actually begin.
      if (spec.command) {
        this.writeTo(session, spec.command, { newline: true, echo: true });
      }

      const maxTimer = setTimeout(() => {
        if (session.finished) return;
        this.stop(session.sessionId, 'policy', 'Maximum terminal lifetime reached');
      }, this.config.maxSessionMs);
      maxTimer.unref?.();
      session.timers.push(maxTimer);

      this.audit.append({
        event: 'session.started',
        sessionId,
        requestId: spec.requestId,
        command: spec.command,
        runtime: spec.runtime,
        cwd: spec.cwd,
        pid: session.pid,
        risk: spec.risk,
        by: spec.approvedBy,
      });

      this.emitEvent({
        type: 'session.started',
        sessionId,
        requestId: spec.requestId,
        title: session.title,
        runtime: session.runtime,
        command: session.command,
        cwd: session.cwd,
        pid: session.pid,
        startedAt: session.startedAt,
        risk: session.risk,
        access: session.access,
        status: session.status,
      });

      return {
        status: 'started',
        sessionId,
        pid: session.pid,
        runtime: session.runtime,
        command: session.command,
        cwd: session.cwd,
      };
    } catch (error) {
      descriptor?.cleanup?.();
      this.audit.append({
        event: 'session.failed',
        requestId: spec.requestId,
        command: spec.command,
        message: error.message,
      });
      this.emitEvent({ type: 'session.error', requestId: spec.requestId, message: error.message });
      return { status: 'error', message: error.message };
    }
  }

  appendOutput(session, stream, chunk) {
    if (session.finished) return;
    const data = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (!data) return;
    session.lastActivityAt = Date.now();
    session.seq += 1;
    const bytes = Buffer.byteLength(data, 'utf8');
    session.outputBytes += bytes;
    const store = stream === 'stderr' ? session.stderr : session.stdout;
    const cap = Math.max(64_000, Math.min(2_000_000, this.config.maxOutputBytes));
    if (session.bytes + bytes <= cap) {
      store.push(data);
      session.bytes += bytes;
    } else {
      session.truncated = true;
      const room = cap - session.bytes;
      if (room > 0) {
        store.push(data.slice(0, room));
        session.bytes += room;
      }
    }
    this.emitEvent({
      type: 'session.output',
      sessionId: session.sessionId,
      stream,
      seq: session.seq,
      data,
    });
    this.touchIdle(session);
  }

  touchIdle(session) {
    if (!this.config.sessionIdleTimeoutMs || session.idleTimer) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (session.finished) return;
      if (Date.now() - session.lastActivityAt >= this.config.sessionIdleTimeoutMs) {
        this.stop(session.sessionId, 'idle', 'Terminal idle timeout');
      }
    }, this.config.sessionIdleTimeoutMs);
    session.idleTimer.unref?.();
    session.timers.push(session.idleTimer);
  }

  write(sessionId, data, { newline = true, echo = true } = {}) {
    const id = text(sessionId, 120);
    if (!id) return { ok: false, reason: 'invalid-session' };
    if (typeof data !== 'string' || !data.length) return { ok: false, reason: 'empty' };
    if (data.length > MAX_WRITE_LENGTH) return { ok: false, reason: 'too-large' };
    // Emergency stop kills every terminal; refuse new stdin until it is reset.
    // Stopping a terminal stays allowed so the stop and shutdown paths work.
    if (this.engine.emergency?.engaged) {
      return {
        ok: false,
        reason: 'emergency-stop',
        message: this.engine.emergency.reason || 'Emergency stop is engaged',
      };
    }
    const session = this.get(id);
    if (!session) return { ok: false, reason: 'not-found' };
    if (session.finished) return { ok: false, reason: 'exited' };
    if (!session.child.stdin || session.child.stdin.destroyed) {
      return { ok: false, reason: 'stdin-closed' };
    }
    return this.writeTo(session, data, { newline, echo });
  }

  writeTo(session, data, { newline = true, echo = true } = {}) {
    try {
      session.child.stdin.write(newline ? `${data}\n` : data);
      session.lastActivityAt = Date.now();
      this.emitEvent({
        type: 'session.input',
        sessionId: session.sessionId,
        data: echo ? data : '',
        hidden: !echo,
      });
      this.audit.append({
        event: 'session.input',
        sessionId: session.sessionId,
        bytes: Buffer.byteLength(data, 'utf8'),
        hidden: !echo,
      });
      return { ok: true, sessionId: session.sessionId };
    } catch (error) {
      return { ok: false, reason: 'write-failed', message: error.message };
    }
  }

  stop(sessionId, by = 'user', reason = 'Stopped by user') {
    const session = this.get(sessionId);
    if (!session) return { ok: false, reason: 'not-found' };
    if (session.finished) return { ok: false, reason: 'exited' };
    session.status = 'stopping';
    session.stopReason = reason;
    session.stopBy = by;
    this.platform.killTree(session.pid, session.child);
    this.emitEvent({ type: 'session.stopping', sessionId, by, reason });
    this.audit.append({ event: 'session.stopped', sessionId, by, reason });
    return { ok: true, sessionId, status: 'stopping' };
  }

  stopAll(reason = 'shutdown', by = 'system') {
    const ids = [];
    for (const session of this.sessions.values()) {
      if (session.finished) continue;
      ids.push(session.sessionId);
      this.stop(session.sessionId, by, reason);
    }
    return ids;
  }

  finish(session, { code = null, signal = null, error = null } = {}) {
    if (session.finished) return;
    const cancelled = session.status === 'stopping' || Boolean(session.stopReason);
    session.finished = true;
    session.status = 'exited';
    for (const timer of session.timers) clearTimeout(timer);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.cleanup?.();
    this.sessions.delete(session.sessionId);
    const durationMs = Date.now() - session.startedAt;
    this.emitEvent({
      type: 'session.exit',
      sessionId: session.sessionId,
      requestId: session.requestId,
      code,
      signal,
      error,
      durationMs,
      cancelled,
      reason: session.stopReason || null,
      outputBytes: session.outputBytes,
      truncated: session.truncated,
    });
    this.audit.append({
      event: 'session.exited',
      history: true,
      id: session.sessionId,
      kind: 'session',
      title: session.title,
      command: session.command,
      runtime: session.runtime,
      cwd: session.cwd,
      status: error ? 'error' : cancelled ? 'cancelled' : code === 0 ? 'success' : 'failed',
      exitCode: code,
      durationMs,
      risk: session.risk.level,
      decision: 'approved',
      by: session.approvedBy || 'unknown',
      source: session.source,
      outputBytes: session.outputBytes,
    });
  }

  shutdown() {
    this.shuttingDown = true;
    for (const session of this.sessions.values()) {
      for (const timer of session.timers) clearTimeout(timer);
    }
    this.stopAll('shutdown', 'system');
  }
}
