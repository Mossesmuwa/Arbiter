/* Exec manager: normalization, policy/dry-run, streaming, persistence.
 *
 * Normalizes exec requests, dedupes by idempotency_key, runs them on a
 * persistent or transient session, captures output through StreamCapture and
 * keeps a bounded in-memory history of results.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { RunnerError } from './errors.js';
import { ulid } from './ids.js';
import { StreamCapture } from './streams.js';
import { quoteForShell } from './session.js';

const MAX_COMMAND_CHARS = 8_000;
const MAX_STDIN_BYTES = 64 * 1024;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const PREVIEW_BYTES = 256 * 1024;
const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const IDEMPOTENCY_MAX = 1_000;
const FINISHED_MAX = 100;

function runnerConfig(config) {
  return config && typeof config.runner === 'object' && config.runner ? config.runner : {};
}

function firstNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeEnv(input) {
  if (input === undefined || input === null) return null;
  if (!isPlainObject(input)) throw new RunnerError('EINVAL', 'env must be a plain object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new RunnerError('EINVAL', `Invalid environment variable name: ${key}`);
    }
    if (typeof value === 'string') out[key] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = String(value);
    else throw new RunnerError('EINVAL', `Environment variable ${key} must be a string`);
  }
  return out;
}

function scriptFamily(shell) {
  if (shell === 'cmd') return 'cmd';
  if (shell === 'powershell' || shell === 'pwsh') return 'ps';
  return 'sh';
}

function trimUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let sliced = Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxBytes)).toString('utf8');
  if (sliced.endsWith('\uFFFD')) sliced = sliced.slice(0, -1);
  return sliced;
}

export class ExecManager extends EventEmitter {
  constructor({ config = null, logger = null, sessions = null, hooks = null } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.sessions = sessions;
    this.hooks = hooks && typeof hooks === 'object' ? hooks : {};
    this.execs = new Map();
    this.finishedOrder = [];
    this.idempotency = new Map();
    this.shuttingDown = false;
    this.spillDir = (config && config.runnerSpillDir) || path.join(os.tmpdir(), 'arbiter-runner-spill');
    this.maxOutputBytes = Math.max(
      64_000,
      firstNumber(runnerConfig(config).maxOutputBytes, config?.maxOutputBytes, 1_048_576),
    );
  }

  async submit(op = {}, ctx = {}) {
    if (this.shuttingDown) throw new RunnerError('ECANCELED', 'Runner is shutting down');
    if (!this.sessions) throw new RunnerError('EINTERNAL', 'ExecManager requires a session registry');
    const req = this._normalize(op, ctx);

    if (req.idempotency) {
      this._pruneIdempotency();
      const hit = this.idempotency.get(req.idempotency);
      if (hit) {
        const original = this.execs.get(hit.execId);
        const reply = { exec_id: hit.execId, request_id: original ? original.request_id : req.requestId };
        if (original && original.finished) reply.result = original.result;
        return reply;
      }
    }

    const execId = ulid();
    if (req.idempotency) {
      this.idempotency.set(req.idempotency, { execId, at: Date.now() });
      this._trimIdempotency();
    }

    if (req.dryRun) {
      if (req.sessionId) {
        const existing = this.sessions.get(req.sessionId);
        if (existing) req.shell = existing.shell;
      }
      return this._dryRun(req, execId);
    }

    // Policy is an execution boundary for every live exec: read access denies
    // anything mutating, and full access still blocks critical commands and
    // honours the deny profile. It runs before a session exists, so a denied
    // command never spawns a shell.
    {
      const { command, risk, decision } = await this._policy(req, execId, { dryRun: false });
      if (this._denied(decision)) {
        const message = (decision && (decision.message || decision.reason)) || 'Denied by the current access mode';
        return {
          exec_id: execId,
          request_id: req.requestId,
          command,
          risk,
          status: 'denied',
          denied: true,
          reason: 'denied',
          message,
        };
      }
    }

    let session = null;
    let transient = false;
    if (req.sessionId) {
      session = this.sessions.get(req.sessionId);
      if (!session) throw new RunnerError('ENOTFOUND', `Session not found: ${req.sessionId}`);
    } else {
      const info = await this.sessions.create({
        shell: req.shell,
        cwd: req.cwd || undefined,
        env: req.env || undefined,
        source: ctx.source,
      });
      session = this.sessions.get(info.session_id);
      transient = true;
      if (!session) throw new RunnerError('EINTERNAL', 'Transient session could not be resolved');
    }
    // The session pins the shell; a request cannot silently change it.
    req.shell = session.shell;

    const exec = this._makeExec(req, execId, session);
    exec.transient = transient;
    this.execs.set(execId, exec);

    const run = this._run(exec, { transient });
    if (req.mode === 'sync') {
      const result = await run;
      return { exec_id: execId, request_id: req.requestId, result };
    }
    run.catch(() => {});
    return { exec_id: execId, request_id: req.requestId };
  }

  async wait(execId, timeoutMs) {
    const exec = this.execs.get(execId);
    if (!exec) throw new RunnerError('ENOTFOUND', `Exec not found: ${execId}`);
    if (exec.finished) return exec.result;
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (result) => {
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      exec.waiters.push(done);
      if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0) {
        timer = setTimeout(() => {
          const index = exec.waiters.indexOf(done);
          if (index >= 0) exec.waiters.splice(index, 1);
          reject(new RunnerError('ETIMEOUT', `Exec did not finish within ${timeoutMs}ms`));
        }, Number(timeoutMs));
        timer.unref?.();
      }
    });
  }

  get(execId) {
    const exec = this.execs.get(execId);
    if (!exec) return null;
    if (exec.finished) return exec.result;
    return {
      exec_id: exec.id,
      request_id: exec.request_id,
      session_id: exec.session.id,
      mode: exec.req.mode,
      shell: exec.req.shell,
      argv: exec.req.argv ? exec.req.argv.slice() : null,
      command: exec.command ?? null,
      cwd: exec.req.cwd || exec.session.cwd,
      started_at: exec.startedAt ? new Date(exec.startedAt).toISOString() : null,
      ended_at: null,
      duration_ms: null,
      reason: null,
      exit_code: null,
      signal: null,
      bytes_stdout: exec.capture.bytes('stdout'),
      bytes_stderr: exec.capture.bytes('stderr'),
      truncated: exec.capture.truncated,
      spill_path: null,
      head: exec.capture.head,
      stdout: '',
      stderr: '',
      provenance: 'untrusted',
      state: 'running',
    };
  }

  list() {
    return [...this.execs.values()].reverse().map((exec) => this.get(exec.id));
  }

  async output(execId, { offset = 0, limit = 65_536 } = {}) {
    const exec = this.execs.get(execId);
    if (!exec) throw new RunnerError('ENOTFOUND', `Exec not found: ${execId}`);
    return exec.capture.read({ offset, limit });
  }

  async stdin(execId, { data, eof = false } = {}) {
    const exec = this.execs.get(execId);
    if (!exec) throw new RunnerError('ENOTFOUND', `Exec not found: ${execId}`);
    if (exec.finished) throw new RunnerError('ECONFLICT', 'Exec has already finished');
    if (data === undefined || data === null) {
      if (!eof) throw new RunnerError('EINVAL', 'stdin requires data or eof');
    } else if (typeof data !== 'string') {
      throw new RunnerError('EINVAL', 'stdin data must be a string');
    } else if (Buffer.byteLength(data, 'utf8') > MAX_STDIN_BYTES) {
      throw new RunnerError('ETOOBIG', `stdin exceeds ${MAX_STDIN_BYTES} bytes`);
    }
    const result = await exec.session.write(data ?? '', { eof: Boolean(eof) });
    return { exec_id: execId, ...result };
  }

  async signal(execId, { sig = 'TERM', grace_ms } = {}) {
    const exec = this.execs.get(execId);
    if (!exec) throw new RunnerError('ENOTFOUND', `Exec not found: ${execId}`);
    const wanted = ['TERM', 'INT', 'KILL'].includes(String(sig).toUpperCase()) ? String(sig).toUpperCase() : 'TERM';
    if (exec.finished) {
      return { exec_id: execId, signal: wanted, mapped: 'none', grace_ms: grace_ms ?? null };
    }
    const mapped = process.platform === 'win32' ? 'KILL' : wanted;
    try {
      Promise.resolve(exec.session.signal(wanted, { graceMs: grace_ms })).catch(() => {});
    } catch {
      /* already gone */
    }
    return { exec_id: execId, signal: wanted, mapped, grace_ms: grace_ms ?? null };
  }

  async shutdown() {
    this.shuttingDown = true;
    const running = [...this.execs.values()].filter((exec) => !exec.finished);
    for (const exec of running) {
      try {
        exec.session.signal('KILL', { graceMs: 100 });
      } catch {
        /* ignore */
      }
    }
    await Promise.allSettled(running.map((exec) => this.wait(exec.id, 2_000).catch(() => null)));
    for (const exec of [...this.execs.values()]) {
      if (exec.transient && exec.session && exec.session.state !== 'closed') {
        try {
          await this.sessions.kill(exec.session.id, { graceMs: 250 });
        } catch {
          /* ignore */
        }
      }
    }
    this.execs.clear();
    this.finishedOrder = [];
    this.idempotency.clear();
  }

  _normalize(op, ctx) {
    if (!isPlainObject(op)) throw new RunnerError('EINVAL', 'exec request must be an object');
    const runner = runnerConfig(this.config);

    const mode = op.mode === undefined || op.mode === null ? 'async' : op.mode;
    if (!['sync', 'async', 'script'].includes(mode)) {
      throw new RunnerError('EINVAL', `Unsupported exec mode: ${mode}`);
    }

    let sessionId = op.session_id ?? ctx.session_id ?? null;
    if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId)) {
      throw new RunnerError('EINVAL', 'session_id must be a non-empty string');
    }

    const hasArgv = op.argv !== undefined && op.argv !== null;
    const hasCommand = op.command !== undefined && op.command !== null;
    if (mode === 'script') {
      if (hasArgv || hasCommand) throw new RunnerError('EINVAL', 'script mode takes script or path, not argv/command');
    } else if (!hasArgv && !hasCommand) {
      throw new RunnerError('EINVAL', 'exec requires argv or command');
    }
    if (hasArgv && hasCommand) throw new RunnerError('EINVAL', 'Use argv or command, not both');

    let argv = null;
    if (hasArgv) {
      if (!Array.isArray(op.argv)) throw new RunnerError('EINVAL', 'argv must be an array');
      if (op.argv.length === 0) throw new RunnerError('EINVAL', 'argv is empty');
      for (const arg of op.argv) {
        if (typeof arg !== 'string') throw new RunnerError('EINVAL', 'argv entries must be strings');
      }
      argv = op.argv.slice();
    }

    let command = null;
    if (hasCommand) {
      if (typeof op.command !== 'string') throw new RunnerError('EINVAL', 'command must be a string');
      if (!op.command.trim()) throw new RunnerError('EINVAL', 'command is empty');
      if (op.command.length > MAX_COMMAND_CHARS) {
        throw new RunnerError('ETOOBIG', `command exceeds ${MAX_COMMAND_CHARS} characters`);
      }
      command = op.command;
    }

    let script = null;
    let scriptPath = null;
    if (mode === 'script') {
      const hasScript = typeof op.script === 'string';
      const hasPath = typeof op.path === 'string' && op.path.trim().length > 0;
      if (hasScript && hasPath) throw new RunnerError('EINVAL', 'Provide script or path, not both');
      if (hasScript) {
        if (Buffer.byteLength(op.script, 'utf8') > MAX_SCRIPT_BYTES) {
          throw new RunnerError('ETOOBIG', `script exceeds ${MAX_SCRIPT_BYTES} bytes`);
        }
        script = op.script;
      } else if (hasPath) {
        scriptPath = path.resolve(op.path);
        let stat;
        try {
          stat = fs.statSync(scriptPath);
        } catch {
          throw new RunnerError('ENOENT', `Script not found: ${scriptPath}`);
        }
        if (!stat.isFile()) throw new RunnerError('EINVAL', `Script path is not a file: ${scriptPath}`);
        if (stat.size > MAX_SCRIPT_BYTES) throw new RunnerError('ETOOBIG', `script exceeds ${MAX_SCRIPT_BYTES} bytes`);
      } else {
        throw new RunnerError('EINVAL', 'script mode requires script or path');
      }
    }

    let stdin = null;
    if (op.stdin !== undefined && op.stdin !== null) {
      if (typeof op.stdin !== 'string') throw new RunnerError('EINVAL', 'stdin must be a string');
      if (Buffer.byteLength(op.stdin, 'utf8') > MAX_STDIN_BYTES) {
        throw new RunnerError('ETOOBIG', `stdin exceeds ${MAX_STDIN_BYTES} bytes`);
      }
      stdin = op.stdin;
    }

    const env = sanitizeEnv(op.env);
    let cwd = null;
    if (op.cwd !== undefined && op.cwd !== null) {
      if (typeof op.cwd !== 'string' || !op.cwd.trim()) throw new RunnerError('EINVAL', 'cwd must be a string');
      cwd = path.resolve(op.cwd);
    }

    const maxTimeoutMs = firstNumber(runner.maxTimeoutMs, this.config?.maxTimeoutMs, 1_800_000);
    const defaultTimeoutMs = firstNumber(runner.defaultTimeoutMs, this.config?.defaultTimeoutMs, 120_000);
    const rawTimeout = op.timeout_ms ?? op.timeoutMs;
    const timeoutMs =
      rawTimeout === undefined || rawTimeout === null
        ? defaultTimeoutMs
        : Math.min(maxTimeoutMs, Math.max(100, Math.trunc(Number(rawTimeout) || defaultTimeoutMs)));

    const dryRun = Boolean(op.dry_run ?? op.dryRun ?? runner.dryRun);
    const shell = op.shell === undefined || op.shell === null
      ? (this.sessions && typeof this.sessions.defaultShell === 'function'
        ? this.sessions.defaultShell()
        : (process.platform === 'win32' ? 'powershell' : 'sh'))
      : String(op.shell).toLowerCase();

    let idempotency = null;
    if (typeof op.idempotency_key === 'string' && op.idempotency_key.trim()) {
      idempotency = op.idempotency_key.trim().slice(0, 200);
    }

    return {
      mode,
      sessionId,
      argv,
      command,
      script,
      scriptPath,
      stdin,
      env,
      cwd,
      timeoutMs,
      dryRun,
      shell,
      access: op.access === 'read' ? 'read' : 'full',
      idempotency,
      requestId: op.request_id ?? op.requestId ?? ctx.request_id ?? ulid(),
    };
  }

  _makeExec(req, execId, session) {
    const spill = this._makeSpill(execId);
    const exec = {
      id: execId,
      request_id: req.requestId,
      req,
      session,
      capture: null,
      spill,
      command: null,
      startedAt: null,
      finished: false,
      result: null,
      waiters: [],
      transient: false,
      preview: { stdout: [], stderr: [], bytes: 0 },
    };
    exec.capture = new StreamCapture({
      maxOutputBytes: this.maxOutputBytes,
      spill,
      onFrame: (frame) => this._onCaptureFrame(exec, frame),
    });
    return exec;
  }

  _makeSpill(execId) {
    if (!this.spillDir) return null;
    try {
      fs.mkdirSync(this.spillDir, { recursive: true, mode: 0o700 });
      const spillPath = path.join(this.spillDir, `${execId}.out`);
      const stream = fs.createWriteStream(spillPath, { flags: 'w', mode: 0o600 });
      stream.on('error', () => {});
      return {
        path: spillPath,
        write: (text) => {
          try {
            return stream.write(text);
          } catch {
            return null;
          }
        },
        end: () =>
          new Promise((resolve) => {
            try {
              stream.end(() => resolve());
            } catch {
              resolve();
            }
          }),
      };
    } catch {
      return null;
    }
  }

  _onCaptureFrame(exec, frame) {
    this._preview(exec, frame);
    const payload = {
      op: 'stream',
      request_id: exec.request_id,
      exec_id: exec.id,
      seq: frame.seq,
      stream: frame.stream,
      offset: frame.offset,
      encoding: 'utf8',
      data: frame.data,
      bytes: frame.bytes,
      credit: frame.credit,
    };
    this.emit('frame', payload);
    try {
      this.hooks.onFrame?.(payload);
    } catch {
      /* hooks must not break streaming */
    }
  }

  _preview(exec, frame) {
    const preview = exec.preview;
    if (preview.bytes >= PREVIEW_BYTES) return;
    let text = frame.data;
    let bytes = Buffer.byteLength(text, 'utf8');
    if (preview.bytes + bytes > PREVIEW_BYTES) {
      text = trimUtf8(text, PREVIEW_BYTES - preview.bytes);
      bytes = Buffer.byteLength(text, 'utf8');
    }
    if (frame.stream === 'stderr') preview.stderr.push(text);
    else preview.stdout.push(text);
    preview.bytes += bytes;
  }

  _resolveCommand(exec) {
    const req = exec.req;
    if (req.mode !== 'script') {
      return req.argv ? req.argv.map((arg) => quoteForShell(req.shell, arg)).join(' ') : req.command;
    }
    const family = scriptFamily(req.shell);
    let file = req.scriptPath;
    if (!file) {
      const ext = family === 'cmd' ? 'cmd' : family === 'ps' ? 'ps1' : 'sh';
      const dir = exec.session.tempDir || os.tmpdir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      file = path.join(dir, `script-${exec.id}.${ext}`);
      const body = family === 'ps' ? `\uFEFF${req.script}` : req.script;
      fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
    }
    if (family === 'cmd') return `call ${quoteForShell(req.shell, file)}`;
    if (family === 'ps') return `& ${quoteForShell(req.shell, file)}`;
    return `bash ${quoteForShell(req.shell, file)}`;
  }

  _dryRunCommand(req) {
    if (req.mode === 'script') {
      if (req.scriptPath) {
        const family = scriptFamily(req.shell);
        if (family === 'cmd') return `call ${quoteForShell(req.shell, req.scriptPath)}`;
        if (family === 'ps') return `& ${quoteForShell(req.shell, req.scriptPath)}`;
        return `bash ${quoteForShell(req.shell, req.scriptPath)}`;
      }
      return '<inline script>';
    }
    return req.argv ? req.argv.map((arg) => quoteForShell(req.shell, arg)).join(' ') : req.command;
  }

  async _policy(req, execId, { dryRun = false } = {}) {
    const command = this._dryRunCommand(req);
    const policy = this.hooks.policy;
    let risk = null;
    if (policy && typeof policy.classify === 'function') {
      try {
        risk = await policy.classify({
          request_id: req.requestId,
          argv: req.argv,
          command,
          cwd: req.cwd,
          shell: req.shell,
          mode: req.mode,
        });
      } catch {
        risk = null;
      }
    }
    let decision = null;
    if (policy && typeof policy.decide === 'function') {
      try {
        decision = await policy.decide({
          request_id: req.requestId,
          exec_id: execId,
          session_id: req.sessionId,
          argv: req.argv,
          command,
          cwd: req.cwd,
          shell: req.shell,
          mode: req.mode,
          access: req.access,
          risk,
          dry_run: Boolean(dryRun),
        });
      } catch (error) {
        decision = { allow: false, reason: 'policy-error', message: error.message };
      }
    }
    return { command, risk, decision };
  }

  async _dryRun(req, execId) {
    const { command, risk, decision } = await this._policy(req, execId, { dryRun: true });
    if (this._denied(decision)) {
      return { exec_id: execId, request_id: req.requestId, reason: 'denied', risk };
    }
    return {
      exec_id: execId,
      request_id: req.requestId,
      dry_run: true,
      argv: req.argv,
      command,
      cwd: req.cwd,
      shell: req.shell,
      risk,
    };
  }

  _denied(decision) {
    if (decision === false) return true;
    if (!isPlainObject(decision)) return false;
    return (
      decision.allow === false ||
      decision.allowed === false ||
      decision.denied === true ||
      decision.decision === 'deny' ||
      decision.decision === 'denied'
    );
  }

  async _run(exec, { transient = false } = {}) {
    const req = exec.req;
    let payload;
    try {
      exec.command = this._resolveCommand(exec);
      exec.startedAt = Date.now();
      payload = await exec.session.exec({
        argv: req.argv || undefined,
        command: req.argv ? undefined : exec.command,
        cwd: req.cwd || undefined,
        env: req.env || undefined,
        timeoutMs: req.timeoutMs,
        stdin: req.stdin || undefined,
        execId: exec.id,
        onFrame: (frame) => exec.capture.push(frame.stream, frame.data),
      });
    } catch (error) {
      payload = {
        exit_code: null,
        signal: null,
        reason: 'spawn_failed',
        error: { code: error instanceof RunnerError ? error.code : 'EINTERNAL', message: error?.message || String(error) },
      };
    }

    let summary;
    try {
      summary = await exec.capture.end();
    } catch {
      summary = exec.capture.summary();
    }

    const startedAt = exec.startedAt || Date.now();
    const durationMs = Math.max(0, Date.now() - startedAt);
    const record = {
      exec_id: exec.id,
      request_id: exec.request_id,
      session_id: exec.session.id,
      mode: req.mode,
      shell: req.shell,
      argv: req.argv ? req.argv.slice() : null,
      command: exec.command ?? null,
      cwd: req.cwd || exec.session.cwd,
      started_at: new Date(startedAt).toISOString(),
      ended_at: new Date().toISOString(),
      duration_ms: durationMs,
      reason: payload.reason || 'exited',
      exit_code: payload.exit_code === undefined ? null : payload.exit_code,
      signal: payload.signal ?? null,
      bytes_stdout: summary.bytes_stdout,
      bytes_stderr: summary.bytes_stderr,
      truncated: summary.truncated,
      spill_path: summary.spill_path,
      head: summary.head,
      stdout: exec.preview.stdout.join(''),
      stderr: exec.preview.stderr.join(''),
      provenance: 'untrusted',
    };
    if (payload.error) record.error = payload.error;

    exec.finished = true;
    exec.result = record;
    exec.exitFrameSeq = summary.seq + 1;
    this._pushFinished(exec.id);

    for (const waiter of exec.waiters.splice(0)) {
      try {
        waiter(record);
      } catch {
        /* ignore */
      }
    }

    const exitFrame = {
      op: 'exec.exit',
      request_id: exec.request_id,
      exec_id: exec.id,
      seq: exec.exitFrameSeq,
      reason: record.reason,
      exit_code: record.exit_code,
      signal: record.signal,
      bytes_stdout: record.bytes_stdout,
      bytes_stderr: record.bytes_stderr,
      duration_ms: record.duration_ms,
      truncated: record.truncated,
      spill_path: record.spill_path,
    };
    this.emit('frame', exitFrame);
    try {
      this.hooks.onFrame?.(exitFrame);
    } catch {
      /* ignore */
    }

    if (exec.spill && exec.spill.path && !summary.truncated) {
      try {
        fs.rmSync(exec.spill.path, { force: true });
      } catch {
        /* best effort */
      }
    }

    try {
      this.hooks.audit?.append?.({ event: 'exec', ...record });
    } catch {
      /* audit failures never break execution */
    }
    try {
      this.hooks.metrics?.record?.('exec', durationMs, record.reason === 'exited' && record.exit_code === 0);
    } catch {
      /* metrics failures never break execution */
    }
    try {
      this.hooks.onExit?.(record);
    } catch {
      /* ignore */
    }

    if (transient) {
      try {
        await this.sessions.kill(exec.session.id, { graceMs: 250 });
      } catch {
        /* best effort */
      }
    }
    return record;
  }

  _pushFinished(execId) {
    this.finishedOrder.push(execId);
    while (this.finishedOrder.length > FINISHED_MAX) {
      const oldest = this.finishedOrder.shift();
      const exec = this.execs.get(oldest);
      if (exec && exec.finished) this.execs.delete(oldest);
    }
  }

  _pruneIdempotency() {
    const cutoff = Date.now() - IDEMPOTENCY_TTL_MS;
    for (const [key, entry] of this.idempotency) {
      if (entry.at < cutoff) this.idempotency.delete(key);
    }
  }

  _trimIdempotency() {
    while (this.idempotency.size > IDEMPOTENCY_MAX) {
      const oldest = this.idempotency.keys().next().value;
      this.idempotency.delete(oldest);
    }
  }
}
