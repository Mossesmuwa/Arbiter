/* Runner protocol: op-based, correlated, additive to the extension protocol.
 *
 * The wire contract lives in docs/RUNNER-PROTOCOL.md. This module owns JSON
 * validation, request correlation, capability negotiation, and dispatch to the
 * execution, session, transfer, audit and host layers.
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

import { APP_VERSION } from '../config.js';
import { RunnerError, toErrorPayload } from './errors.js';
import { ulid, isUlid } from './ids.js';
import { SessionRegistry, availableShells } from './session.js';
import { ExecManager } from './exec.js';
import { TransferManager } from './transfer.js';
import { RunnerAudit } from './audit.js';
import { RunnerMetrics } from './metrics.js';
import { Tracer, newTraceId } from './trace.js';
import { runnerHealth } from './health.js';
import { HostRegistry } from './hosts.js';
import { detectPrivilege } from './privilege.js';
import { describeSandbox } from './sandbox.js';
import { readFileRange } from './output.js';
import { decide, PROVENANCE } from './policy.js';

export const RUNNER_PROTO = '1.0';
const PROTO_MAJOR = '1';
const MAX_SCRIPT_BYTES = 1_048_576;
const MAX_COMMAND_CHARS = 8_000;

function int(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function text(value, max = 400) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function detectShells() {
  // Availability is probed through PATH, so non-standard prefixes such as
  // /usr/local/bin, /opt/homebrew/bin or Nix profiles are honoured.
  return availableShells(process.platform);
}

function normalizeArgv(argv) {
  if (!Array.isArray(argv)) return null;
  if (!argv.length || argv.length > 512) {
    throw new RunnerError('EINVAL', 'argv must contain between 1 and 512 entries');
  }
  const out = argv.map((entry) => {
    if (typeof entry !== 'string') throw new RunnerError('EINVAL', 'argv entries must be strings');
    if (entry.length > 65_536) throw new RunnerError('ETOOBIG', 'an argv entry is too large');
    return entry;
  });
  return out;
}

export class Runner {
  constructor({ config, logger, platform }) {
    this.config = config;
    this.logger = logger;
    this.platform = platform;
    this.audit = new RunnerAudit(config.runnerAuditPath, { logger });
    this.metrics = new RunnerMetrics({});
    this.tracer = new Tracer({ maxEvents: 2000 });
    this.sessions = new SessionRegistry({ config, logger });
    this.sandbox = describeSandbox({ platform: process.platform, config });
    this.exec = new ExecManager({
      config,
      logger,
      sessions: this.sessions,
      hooks: {
        audit: this.audit,
        metrics: this.metrics,
        policy: {
          decide: (input) => this.policyDecision(input),
        },
        onFrame: (frame) => this.emitExecFrame(frame),
        onExit: (frame) => this.emitExecFrame(frame),
      },
    });
    this.transfers = new TransferManager({
      allowedRoots: config.allowedRoots,
      tmpDir: config.tmpDir,
      logger,
    });
    this.hosts = new HostRegistry({
      config,
      logger,
      exec: this.exec,
    });
    this.info = null;
    this.infoAt = 0;
    this.listeners = new Set();
    this.execRequests = new Map();
    this.pending = new Map();
    this.closed = false;
  }

  async capabilityInfo() {
    if (this.info && Date.now() - this.infoAt < 30_000) return this.info;
    const elevation = await detectPrivilege({ platform: process.platform });
    this.info = {
      name: 'arbiter-runner',
      version: APP_VERSION,
      os: `${process.platform}/${os.release()}`,
      arch: process.arch,
      hostname: os.hostname(),
      shells: detectShells(),
      pty: Boolean(this.sessions.ptyAvailable),
      stdin: true,
      elevation,
      sandbox: this.sandbox,
      limits: {
        max_output_bytes: this.config.runner.maxOutputBytes,
        max_timeout_ms: this.config.runner.maxTimeoutMs,
        max_sessions: this.config.runner.maxSessions,
        max_script_bytes: MAX_SCRIPT_BYTES,
      },
      features: [
        'stream', 'spill', 'transfer', 'signals', 'snapshot', 'dry_run',
        'foreign_hosts', 'metrics', 'provenance', 'redaction', 'tracing', 'health',
      ],
    };
    this.infoAt = Date.now();
    return this.info;
  }

  async policyDecision(input) {
    const runner = this.config.runner;
    return decide({
      ...input,
      mode: input.access === 'read' ? 'read' : 'full',
      profile: runner.profile,
      blockCritical: this.config.blockCritical,
    });
  }

  attach(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitExecFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    const requestId = this.execRequests.get(frame.exec_id) || null;
    for (const listener of this.listeners) {
      try {
        listener(frame, requestId);
      } catch (error) {
        this.logger?.debug('runner frame listener failed', error);
      }
    }
    if (frame.reason && frame.reason !== 'running' && frame.reason !== 'queued') {
      this.execRequests.delete(frame.exec_id);
    }
  }

  async handle(message, client) {
    const started = Date.now();
    const op = text(message.op, 60);
    const requestId = isUlid(message.request_id) ? message.request_id : ulid();
    const clientInfo = client && client.client ? client.client : client;
    // One request is one trace. The ids are minted here so even a rejected
    // request (bad proto, unknown op) is echoable and everything that happens
    // while serving it is correlated.
    const traceId = newTraceId();
    const traced = Boolean(op) && op !== 'trace.list' && op !== 'trace.clear';
    const span = traced ? this.tracer.start(op, { trace_id: traceId, request_id: requestId }) : null;
    let response;
    let failed = false;
    try {
      if (!op) throw new RunnerError('EINVAL', 'op is required');
      response = await this.dispatch(op, message, { requestId, client: clientInfo, traceId, span });
      this.metrics.record(op, Date.now() - started, true);
    } catch (error) {
      failed = true;
      const payload = toErrorPayload(error);
      this.metrics.record(op || 'unknown', Date.now() - started, false);
      response = { op: 'error', request_id: requestId, error: payload };
      if (error instanceof RunnerError && error.code === 'EPROTO') {
        response.close = 4002;
      }
    }
    if (span) {
      this.tracer.finish(span, {
        ok: !failed,
        ...(failed ? { error: response.error } : {}),
        fields: { request_id: requestId },
      });
    }
    return { ...response, request_id: requestId, trace_id: traceId };
  }

  async dispatch(op, message, ctx) {
    switch (op) {
      case 'hello':
        return this.onHello(message, ctx);
      case 'heartbeat':
        return { op: 'heartbeat.ok', time: new Date().toISOString(), uptime_ms: Math.round(process.uptime() * 1000) };
      case 'capabilities':
        return { op: 'capabilities', runner: await this.capabilityInfo() };

      case 'session.create':
        return this.onSessionCreate(message);
      case 'session.list':
        return { op: 'session.list', sessions: this.sessions.list() };
      case 'session.get':
        return this.onSessionGet(message);
      case 'session.detach':
        return this.onSessionControl('detach', message);
      case 'session.resume':
        return this.onSessionControl('resume', message);
      case 'session.reset':
        return this.onSessionControl('reset', message);
      case 'session.snapshot':
        return this.onSessionControl('snapshot', message);
      case 'session.restore':
        return this.onSessionControl('restore', message);
      case 'session.kill':
        return this.onSessionControl('kill', message);
      case 'session.write':
        return this.onSessionWrite(message);

      case 'exec':
        return this.onExec(message, ctx);
      case 'exec.wait':
        return this.onExecWait(message);
      case 'exec.list':
        return { op: 'exec.list', execs: this.exec.list() };
      case 'exec.get':
        return this.onExecGet(message);
      case 'exec.output':
        return this.onExecOutput(message);
      case 'stdin':
        return this.onStdin(message);
      case 'signal':
        return this.onSignal(message);

      case 'read':
        return this.onRead(message);
      case 'put':
        return this.onPut(message, ctx);
      case 'get':
        return this.onGet(message, ctx);
      case 'get.chunk':
        return this.onGetChunk(message);
      case 'get.end':
        return this.onGetEnd(message);
      case 'transfer.chunk':
        return this.onPutChunk(message);
      case 'transfer.done':
        return this.onPutFinish(message);
      case 'transfer.abort':
        return this.onPutAbort(message);
      case 'transfer.manifest':
        return this.onManifest(message);

      case 'audit.replay':
        return this.onAuditReplay(message);
      case 'trace.list': {
        const page = this.tracer.list({
          since: int(message.since, 0, Number.MAX_SAFE_INTEGER, 0),
          limit: int(message.limit, 1, this.tracer.maxEvents, 100),
          trace_id: text(message.trace_id, 200),
        });
        return { op: 'trace.list', ...page };
      }
      case 'trace.clear':
        this.tracer.clear();
        return { op: 'trace.clear', cleared: true };
      case 'health.get': {
        const health = await runnerHealth({
          config: this.config,
          sessions: this.sessions.list().length,
          execs: this.exec.list().length,
          running: this.exec.list().filter((entry) => entry && entry.state === 'running').length,
          extraPaths: [this.config.dir],
        });
        return { op: 'health.get', health };
      }
      case 'metrics.get': {
        let diskFreeBytes = null;
        try {
          const stat = await fs.promises.statfs(this.config.dir);
          diskFreeBytes = Number(stat.bavail) * Number(stat.bsize);
        } catch {
          diskFreeBytes = null;
        }
        return {
          op: 'metrics.get',
          metrics: this.metrics.snapshot(),
          health: this.metrics.health({
            sessions: this.sessions.list().length,
            execs: this.exec.list().length,
            diskFreeBytes,
          }),
          disk_free_bytes: diskFreeBytes,
        };
      }
      case 'hosts.list':
        return { op: 'hosts.list', hosts: this.hosts.list() };
      case 'hosts.capabilities':
        return { op: 'hosts.capabilities', host: text(message.host, 60), capabilities: this.hosts.capabilities(message.host) };

      default:
        throw new RunnerError('EINVAL', `Unknown op: ${op}`, {
          hint: 'See docs/RUNNER-PROTOCOL.md for the supported ops',
        });
    }
  }

  async onHello(message, ctx) {
    const proto = text(message.proto, 20) || '1.0';
    if (proto.split('.')[0] !== PROTO_MAJOR) {
      throw new RunnerError('EPROTO', `Runner protocol ${RUNNER_PROTO} required`, {
        hint: 'Negotiate the major version from hello.ok.proto',
      });
    }
    if (!ctx.client.authenticated) {
      throw new RunnerError('EAUTH', 'hello must be authenticated before other ops');
    }
    ctx.client.proto = proto;
    ctx.client.hello = true;
    return {
      op: 'hello.ok',
      proto: RUNNER_PROTO,
      runner: await this.capabilityInfo(),
      policy: {
        block_critical: this.config.blockCritical,
        dry_run: this.config.runner.dryRun,
        redact: this.config.runner.redact,
        profile: this.config.runner.profile,
        provenance: PROVENANCE,
      },
    };
  }

  async onSessionCreate(message) {
    const sessionId = isUlid(message.session_id) ? message.session_id : ulid();
    const info = await this.sessions.create({
      session_id: sessionId,
      shell: text(message.shell, 40) || undefined,
      cwd: text(message.cwd, 1_024) || undefined,
      env: object(message.env),
      pty: Boolean(message.pty),
      cols: int(message.cols, 20, 500, 120),
      rows: int(message.rows, 5, 300, 30),
      source: object(message.source),
    });
    await this.appendAudit({ event: 'session.create', session_id: sessionId, shell: info.shell, cwd: info.cwd });
    return { op: 'session.ok', session: info };
  }

  onSessionGet(message) {
    const id = this.requireId(message.session_id, 'session_id');
    const info = this.sessions.get(id);
    if (!info) throw new RunnerError('ENOTFOUND', 'Session not found', { details: { session_id: id } });
    return { op: 'session.ok', session: typeof info.info === 'function' ? info.info() : info };
  }

  async onSessionControl(action, message) {
    const id = this.requireId(message.session_id, 'session_id');
    const session = this.sessions.get(id);
    if (!session) throw new RunnerError('ENOTFOUND', 'Session not found', { details: { session_id: id } });
    let sessionInfo;
    if (action === 'detach') sessionInfo = await this.sessions.detach(id);
    else if (action === 'resume') sessionInfo = await this.sessions.resume(id);
    else if (action === 'reset') sessionInfo = await this.sessions.reset(id);
    else if (action === 'snapshot') {
      const snapshot = await this.sessions.snapshot(id);
      return { op: 'session.snapshot', session_id: id, snapshot };
    } else if (action === 'restore') {
      sessionInfo = await this.sessions.restore(id, object(message.snapshot));
    } else {
      const graceMs = int(message.grace_ms, 0, 60_000, this.config.runner.signalGraceMs);
      const result = await this.sessions.kill(id, { graceMs });
      await this.appendAudit({ event: 'session.kill', session_id: id, grace_ms: graceMs });
      return { op: 'session.ok', session_id: id, exit: result?.exit ?? null };
    }
    return { op: 'session.ok', session: sessionInfo };
  }

  async onExec(message, ctx) {
    if (message.host !== undefined || message.hosts !== undefined) {
      return this.onFanOut(message, ctx);
    }
    const mode = ['sync', 'async', 'script'].includes(message.mode) ? message.mode : 'async';
    const argv = message.argv === undefined ? null : normalizeArgv(message.argv);
    const command = text(message.command, MAX_COMMAND_CHARS);
    if (!argv && !command && message.script === undefined && !message.path) {
      throw new RunnerError('EINVAL', 'exec requires argv, command, script or path');
    }
    if (argv && command) throw new RunnerError('EINVAL', 'Use either argv or command, not both');
    const script = message.script === undefined ? null : String(message.script);
    if (script && Buffer.byteLength(script, 'utf8') > MAX_SCRIPT_BYTES) {
      throw new RunnerError('ETOOBIG', 'script is larger than 1 MB');
    }
    const op = {
      request_id: ctx.requestId,
      session_id: message.session_id ? this.requireId(message.session_id, 'session_id') : null,
      mode,
      argv,
      command: command || null,
      script,
      path: message.path ? text(message.path, 1_024) : null,
      cwd: text(message.cwd, 1_024) || null,
      env: object(message.env),
      stdin: typeof message.stdin === 'string' ? message.stdin : null,
      timeout_ms: int(message.timeout_ms, 100, this.config.runner.maxTimeoutMs, this.config.runner.defaultTimeoutMs),
      idempotency_key: text(message.idempotency_key, 200) || null,
      pty: Boolean(message.pty),
      access: message.access === 'read' ? 'read' : 'full',
      dry_run: Boolean(message.dry_run) || this.config.runner.dryRun,
      detach: Boolean(message.detach),
      source: object(message.source),
    };
    const submitted = await this.exec.submit(op, { client: ctx.client });
    const execId = submitted && (submitted.exec_id || submitted.execId);
    if (!execId) throw new RunnerError('EINTERNAL', 'Exec manager returned no exec id');
    this.execRequests.set(execId, ctx.requestId);
    if (submitted.result) {
      return { op: 'exec.result', exec_id: execId, result: submitted.result };
    }
    // Dry-run/denied submissions are complete results, not live execs.
    if (op.dry_run || submitted.dry_run || submitted.reason === 'denied') {
      return { op: 'exec.result', exec_id: execId, result: submitted };
    }
    if (op.detach) {
      return { op: 'exec.started', exec_id: execId, detached: true };
    }
    if (mode === 'sync') {
      const result = await this.exec.wait(execId, op.timeout_ms + 10_000);
      return { op: 'exec.result', exec_id: execId, result };
    }
    return { op: 'exec.started', exec_id: execId };
  }

  async onFanOut(message, ctx) {
    const selector = message.hosts !== undefined ? message.hosts : message.host;
    const { argv, command } = message;
    const base = {
      argv: argv === undefined ? null : normalizeArgv(argv),
      command: text(command, MAX_COMMAND_CHARS),
      cwd: text(message.cwd, 1_024) || null,
      env: object(message.env),
      timeout_ms: int(message.timeout_ms, 100, this.config.runner.maxTimeoutMs, this.config.runner.defaultTimeoutMs),
      mode: 'sync',
      dry_run: Boolean(message.dry_run) || this.config.runner.dryRun,
    };
    const results = await this.hosts.fanOut(selector, base, {
      timeoutMs: base.timeout_ms,
      concurrency: int(message.concurrency, 1, 16, 4),
    });
    return { op: 'exec.fanout', request_id: ctx.requestId, ...results };
  }

  onExecGet(message) {
    const id = this.requireId(message.exec_id, 'exec_id');
    const record = this.exec.get(id);
    if (!record) throw new RunnerError('ENOTFOUND', 'Exec not found', { details: { exec_id: id } });
    return { op: 'exec.result', exec_id: id, result: record };
  }

  async onExecWait(message) {
    const id = this.requireId(message.exec_id, 'exec_id');
    const timeoutMs = int(message.timeout_ms, 100, 3_700_000, this.config.runner.maxTimeoutMs + 10_000);
    const result = await this.exec.wait(id, timeoutMs);
    return { op: 'exec.result', exec_id: id, result };
  }

  async onExecOutput(message) {
    const id = this.requireId(message.exec_id, 'exec_id');
    const data = await this.exec.output(id, {
      offset: int(message.offset, 0, Number.MAX_SAFE_INTEGER, 0),
      limit: int(message.limit, 1, 1_048_576, 65_536),
    });
    return { op: 'exec.output', exec_id: id, ...data };
  }

  async onStdin(message) {
    if (message.session_id && !message.exec_id) {
      const id = this.requireId(message.session_id, 'session_id');
      const session = this.sessions.get(id);
      if (!session) throw new RunnerError('ENOTFOUND', 'Session not found', { details: { session_id: id } });
      const result = session.write(typeof message.data === 'string' ? message.data : '', { eof: Boolean(message.eof) });
      return { op: 'stdin.ok', session_id: id, ...result };
    }
    const id = this.requireId(message.exec_id, 'exec_id');
    const result = await this.exec.stdin(id, {
      data: typeof message.data === 'string' ? message.data : '',
      eof: Boolean(message.eof),
    });
    return { op: 'stdin.ok', exec_id: id, ...result };
  }

  async onSessionWrite(message) {
    const id = this.requireId(message.session_id, 'session_id');
    const session = this.sessions.get(id);
    if (!session) throw new RunnerError('ENOTFOUND', 'Session not found', { details: { session_id: id } });
    if (session.state === 'closed') throw new RunnerError('ENOTFOUND', 'Session is closed');
    const data = typeof message.data === 'string' ? message.data : '';
    if (data.length > 65_536) throw new RunnerError('ETOOBIG', 'session data is larger than 64 KB');
    const result = session.write(data, { eof: Boolean(message.eof), newline: message.newline !== false });
    return { op: 'session.write.ok', session_id: id, ...result };
  }

  async onSignal(message) {
    const id = this.requireId(message.exec_id || message.session_id, 'exec_id');
    const sig = ['TERM', 'INT', 'KILL'].includes(String(message.sig || '').toUpperCase())
      ? String(message.sig).toUpperCase()
      : 'TERM';
    const graceMs = int(message.grace_ms, 0, 60_000, this.config.runner.signalGraceMs);
    const result = await this.exec.signal(id, { sig, grace_ms: graceMs });
    await this.appendAudit({ event: 'exec.signal', exec_id: id, sig, grace_ms: graceMs });
    return { op: 'signal.ok', exec_id: id, ...result };
  }

  async onRead(message) {
    const filePath = text(message.path, 1_024);
    if (!filePath) throw new RunnerError('EINVAL', 'path is required');
    const result = await readFileRange(filePath, {
      offset: int(message.offset, 0, Number.MAX_SAFE_INTEGER, 0),
      limit: int(message.limit, 1, 1_048_576, 65_536),
      allowedRoots: this.config.allowedRoots,
    });
    return { op: 'read.ok', path: filePath, ...result };
  }

  async onPut(message, ctx) {
    const p = text(message.path, 1_024);
    if (!p) throw new RunnerError('EINVAL', 'path is required');
    const started = await this.transfers.putBegin({
      path: p,
      size: int(message.size, 0, Number.MAX_SAFE_INTEGER, 0),
      sha256: text(message.sha256, 128) || null,
      mode: message.mode,
      overwrite: Boolean(message.overwrite),
    });
    await this.appendAudit({ event: 'transfer.put.begin', transfer_id: started.transfer_id, path: p, size: started.size });
    return { op: 'transfer.begin', request_id: ctx.requestId, ...started };
  }

  async onPutChunk(message) {
    const id = this.requireId(message.transfer_id, 'transfer_id');
    const result = await this.transfers.putChunk(id, {
      offset: int(message.offset, 0, Number.MAX_SAFE_INTEGER, 0),
      data: typeof message.data === 'string' ? message.data : '',
      encoding: message.encoding === 'utf8' ? 'utf8' : 'base64',
    });
    return { op: 'transfer.chunk', transfer_id: id, ...result };
  }

  async onPutFinish(message) {
    const id = this.requireId(message.transfer_id, 'transfer_id');
    const result = await this.transfers.putFinish(id);
    await this.appendAudit({ event: 'transfer.put.done', transfer_id: id, path: result.path, bytes: result.bytes, sha256: result.sha256 });
    return { op: 'transfer.done', transfer_id: id, ...result };
  }

  async onPutAbort(message) {
    const id = this.requireId(message.transfer_id, 'transfer_id');
    await this.transfers.putAbort(id);
    return { op: 'transfer.aborted', transfer_id: id };
  }

  async onGet(message) {
    const p = text(message.path, 1_024);
    if (!p) throw new RunnerError('EINVAL', 'path is required');
    const started = await this.transfers.getBegin({
      path: p,
      offset: int(message.offset, 0, Number.MAX_SAFE_INTEGER, 0),
      limit: int(message.limit, 1, 1_048_576, 1_048_576),
    });
    return { op: 'transfer.begin', ...started };
  }

  async onGetChunk(message) {
    const id = this.requireId(message.transfer_id, 'transfer_id');
    const chunk = await this.transfers.getChunk(id, {
      offset: int(message.offset, 0, Number.MAX_SAFE_INTEGER, 0),
      limit: int(message.limit, 1, 1_048_576, 1_048_576),
    });
    return { op: 'transfer.chunk', transfer_id: id, ...chunk };
  }

  async onGetEnd(message) {
    const id = this.requireId(message.transfer_id, 'transfer_id');
    if (typeof this.transfers.getEnd === 'function') await this.transfers.getEnd(id);
    return { op: 'transfer.done', transfer_id: id };
  }

  async onManifest(message) {
    const p = text(message.path, 1_024);
    if (!p) throw new RunnerError('EINVAL', 'path is required');
    const manifest = await this.transfers.manifest({
      path: p,
      include: Array.isArray(message.include) ? message.include.map((v) => text(v, 200)).filter(Boolean) : [],
      exclude: Array.isArray(message.exclude) ? message.exclude.map((v) => text(v, 200)).filter(Boolean) : [],
    });
    return { op: 'transfer.manifest', ...manifest };
  }

  async onAuditReplay(message) {
    const page = await this.audit.replay({
      since: int(message.since, 0, Number.MAX_SAFE_INTEGER, 0),
      limit: int(message.limit, 1, 1_000, 100),
    });
    return { op: 'audit.replay', ...page };
  }

  requireId(value, name) {
    if (typeof value !== 'string' || !isUlid(value)) {
      throw new RunnerError('EINVAL', `${name} must be a ULID`, { details: { value: String(value ?? '').slice(0, 80) } });
    }
    return value;
  }

  async appendAudit(entry) {
    try {
      await this.audit.append({ ...entry, provenance: PROVENANCE });
    } catch (error) {
      this.logger?.debug('runner audit append failed', error);
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    try { await this.hosts.shutdown(); } catch { /* best effort */ }
    try { await this.exec.shutdown(); } catch { /* best effort */ }
    try { await this.sessions.shutdown(); } catch { /* best effort */ }
    try { await this.transfers.shutdown(); } catch { /* best effort */ }
    try { await this.audit.close(); } catch { /* best effort */ }
  }
}

export function createRunner(options) {
  return new Runner(options);
}
