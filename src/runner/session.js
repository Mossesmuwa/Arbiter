/* Persistent shell sessions for the runner protocol.
 *
 * A session pins one shell process plus its cwd/env. Commands are written to
 * the shell's stdin wrapped with a unique sentinel line so the exit code is
 * recoverable without spawning a process per command.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { RunnerError } from './errors.js';
import { ulid } from './ids.js';

const DEFAULT_GRACE_MS = 5_000;
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh']);
const WINDOWS_SHELLS = new Set(['powershell', 'pwsh', 'cmd']);

/** Resolve an executable through PATH (honouring PATHEXT on Windows). */
export function findExecutable(name, platform = process.platform) {
  const exts = platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        const candidate = path.join(dir, ext ? `${name}${ext.toLowerCase()}` : name);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/** Shells that actually exist on this host, in preference order. */
export function availableShells(platform = process.platform) {
  if (platform === 'win32') {
    const shells = [];
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const exists = (file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    };
    if (exists(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))) {
      shells.push('powershell');
    }
    if (exists(path.join(systemRoot, 'System32', 'cmd.exe'))) shells.push('cmd');
    if (
      process.env.PWSH ||
      findExecutable('pwsh', platform) ||
      exists(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'))
    ) {
      shells.push('pwsh');
    }
    return shells;
  }
  return ['bash', 'sh', 'zsh'].filter((shell) => findExecutable(shell, platform));
}

function runnerConfig(config) {
  return config && typeof config.runner === 'object' && config.runner ? config.runner : {};
}

function shellFamily(shell) {
  if (shell === 'cmd') return 'cmd';
  if (shell === 'bash' || shell === 'sh' || shell === 'zsh') return 'bash';
  return 'powershell';
}

function sessionRoot(config) {
  const dir = config && config.runnerSessionDir;
  return typeof dir === 'string' && dir ? dir : path.join(os.tmpdir(), 'arbiter-runner-sessions');
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Quote one argv element for the given shell. */
export function quoteForShell(shell, arg) {
  const value = arg === null || arg === undefined ? '' : String(arg);
  const family = shellFamily(shell);
  if (family === 'powershell') return `'${value.replace(/'/g, "''")}'`;
  if (family === 'cmd') {
    let escaped = value.replace(/"/g, '\\"');
    if (escaped.endsWith('\\')) escaped += '\\';
    return `"${escaped}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function spawnSpec(shell) {
  if (shell === 'cmd') return { file: 'cmd.exe', args: ['/Q', '/D'] };
  if (shell === 'bash') return { file: 'bash', args: ['-l'] };
  if (shell === 'zsh') return { file: 'zsh', args: ['-l'] };
  // `sh` may be dash or busybox, where `-l` is not portable. A plain
  // non-interactive stdin shell is the safe common denominator.
  if (shell === 'sh') return { file: 'sh', args: [] };
  if (shell === 'pwsh') {
    return { file: process.platform === 'win32' ? 'pwsh.exe' : 'pwsh', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'] };
  }
  return {
    file: process.platform === 'win32' ? 'powershell.exe' : 'powershell',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'],
  };
}

function sanitizeEnv(input) {
  const out = {};
  if (input === undefined || input === null) return out;
  if (!isPlainObject(input)) throw new RunnerError('EINVAL', 'env must be a plain object');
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

function baseEnv() {
  const env = { ...process.env };
  delete env.ARBITER_TOKEN;
  delete env.ARBITER_HOME;
  return env;
}

/** Snapshot env is ours, not user input: copy it without name-shape rules. */
function cloneEnv(input) {
  if (!isPlainObject(input)) throw new RunnerError('EINVAL', 'env must be a plain object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!key) continue;
    if (typeof value === 'string') out[key] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = String(value);
  }
  return out;
}

function cdCommand(shell, target) {
  const family = shellFamily(shell);
  if (family === 'cmd') return `cd /d ${quoteForShell(shell, target)}`;
  if (family === 'bash') return `cd -- ${quoteForShell(shell, target)}`;
  return `Set-Location -LiteralPath ${quoteForShell(shell, target)}`;
}

function setEnvCommand(shell, key, value) {
  // Windows inherits names such as ProgramFiles(x86) that are not valid bare
  // identifiers in any of these shells. They are already in the spawned
  // process environment, so leave them untouched instead of breaking the line.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
  const family = shellFamily(shell);
  if (family === 'cmd') return `set "${key}=${String(value).replace(/["\r\n]/g, '')}"`;
  if (family === 'bash') return `export ${key}=${quoteForShell(shell, value)}`;
  return `$env:${key} = ${quoteForShell(shell, value)}`;
}

function unsetEnvCommand(shell, key) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;
  const family = shellFamily(shell);
  if (family === 'cmd') return `set "${key}="`;
  if (family === 'bash') return `unset ${key}`;
  return `Remove-Item -LiteralPath Env:${key} -ErrorAction SilentlyContinue`;
}

function joinStatements(shell, parts) {
  const sep = shellFamily(shell) === 'cmd' ? ' & ' : '; ';
  return parts.filter(Boolean).join(sep);
}

function wrapCommand(shell, command, marker) {
  const family = shellFamily(shell);
  const markerLiteral = `"${marker}$LASTEXITCODE"`;
  if (family === 'cmd') return `( ${command} ) & echo ${marker}%ERRORLEVEL%`;
  if (family === 'bash') {
    const body = command.trimEnd().endsWith(';') ? command : `${command};`;
    return `{ ${body} }; printf '${marker}%s\\n' "$?"`;
  }
  return `& { ${command} }; Write-Output ${markerLiteral}`;
}

function wrapWithStdin(shell, command, marker, file) {
  const family = shellFamily(shell);
  const quoted = quoteForShell(shell, file);
  const markerLiteral = `"${marker}$LASTEXITCODE"`;
  if (family === 'cmd') return `( ${command} ) < ${quoted} & echo ${marker}%ERRORLEVEL%`;
  if (family === 'bash') {
    const body = command.trimEnd().endsWith(';') ? command : `${command};`;
    return `{ ${body} } < ${quoted}; printf '${marker}%s\\n' "$?"`;
  }
  return `Get-Content -Raw -LiteralPath ${quoted} | & { ${command} }; Write-Output ${markerLiteral}`;
}

function unquote(value) {
  const text = String(value).trim();
  if (
    text.length >= 2 &&
    ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"')))
  ) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * Resolve a lone directory-change command (`cd /tmp`, `Set-Location C:\x`)
 * against the session cwd. Returns null when the command is not a single,
 * unambiguous navigation that exists on disk. Compound commands such as
 * `cd /tmp && make` are not guessed at because either side may fail.
 */
export function navigateTarget(command, shell, cwd) {
  const text = String(command ?? '').trim();
  if (!text || /[;&|\n\r]/.test(text) || /\$|%|`/.test(text)) return null;
  const family = shellFamily(shell);
  let raw = null;
  if (family === 'bash') {
    const match = text.match(/^cd(?:\s+--)?(?:\s+(.*))?$/is);
    if (!match) return null;
    raw = match[1] === undefined || match[1] === '' ? '~' : unquote(match[1]);
  } else if (family === 'cmd') {
    const match = text.match(/^(?:cd|chdir)(?:\s+\/d)?(?:\s+(.*))?$/is);
    if (!match || match[1] === undefined || match[1] === '') return null;
    raw = unquote(match[1]);
  } else {
    const match = text.match(/^(?:cd|chdir|sl|set-location)(?:\s+(?:-literalpath|-path))?(?:\s+(.*))?$/is);
    if (!match || match[1] === undefined || match[1] === '') return null;
    raw = unquote(match[1]);
  }
  if (!raw) return null;
  if (family === 'bash' && raw.startsWith('~')) raw = path.join(os.homedir(), raw.slice(1));
  const resolved = path.resolve(cwd || process.cwd(), raw);
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  return resolved;
}

export class ShellSession {
  constructor({
    id,
    shell,
    cwd,
    env,
    pty = false,
    cols = 80,
    rows = 24,
    width = null,
    tempDir = null,
    config = null,
    logger = null,
    now = Date.now,
    source = null,
    ptyModule = null,
  }) {
    this.id = id;
    this.shell = shell;
    this.cwd = cwd;
    this.env = { ...env };
    this.state = 'ready';
    this.pid = null;
    this.pty = Boolean(pty);
    this.cols = cols;
    this.rows = rows;
    this.width = width;
    this.createdAt = now();
    this.source = source;
    this.tempDir = tempDir;

    this.config = config;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : Date.now;
    this.graceMs = Number.isFinite(Number(runnerConfig(config).signalGraceMs))
      ? Math.max(0, Number(runnerConfig(config).signalGraceMs))
      : DEFAULT_GRACE_MS;

    this._baselineCwd = cwd;
    this._baselineEnv = { ...env };
    this._ptyModule = ptyModule;
    this._ptyProc = null;
    this._child = null;
    this._current = null;
    this._exited = null;
    this._closeWaiters = [];
    this._closePromise = null;
    this._closeResult = null;
    this._keepArtifacts = false;
    this._eol = shellFamily(shell) === 'cmd' ? '\r\n' : '\n';
  }

  async start() {
    if (this.pty) {
      await this._startPty();
    } else {
      await this._startChild();
    }
    this._writePreamble();
    return this.info();
  }

  async _startChild() {
    const spec = spawnSpec(this.shell);
    const child = spawn(spec.file, spec.args, {
      cwd: this.cwd,
      env: this.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._child = child;
    this.pid = child.pid ?? null;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    // A force-killed shell can emit EPIPE asynchronously on its pipes; without
    // listeners that becomes an uncaught exception in the runner process.
    child.stdin?.on('error', () => {});
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    child.stdout?.on('data', (chunk) => this._onStdout(String(chunk)));
    child.stderr?.on('data', (chunk) => this._onStderr(String(chunk)));
    child.once('close', (code, signal) => this._onClose(code ?? null, signal ?? null));

    await new Promise((resolve, reject) => {
      let settled = false;
      child.once('spawn', () => {
        settled = true;
        resolve();
      });
      child.once('error', (error) => {
        if (!settled) {
          settled = true;
          reject(this._spawnError(error));
          return;
        }
        this.logger?.warn?.('session process error', { session_id: this.id, message: error.message });
        if (this._current) this._finish(this._current, { exit_code: null, signal: null, reason: 'spawn_failed' });
      });
    });
  }

  async _startPty() {
    const mod = this._ptyModule;
    const spawnPty = mod && (typeof mod.spawn === 'function' ? mod.spawn : mod.default?.spawn);
    if (typeof spawnPty !== 'function') {
      throw new RunnerError('EUNSUPPORTED', 'PTY support is not available');
    }
    const spec = spawnSpec(this.shell);
    const proc = spawnPty(spec.file, spec.args, {
      name: 'xterm-color',
      cols: this.cols || 80,
      rows: this.rows || 24,
      cwd: this.cwd,
      env: this.env,
    });
    this._ptyProc = proc;
    this.pid = proc.pid ?? null;
    proc.onData((data) => this._onStdout(String(data)));
    proc.onExit(({ exitCode, signal }) => this._onClose(exitCode ?? null, signal ?? null));
  }

  _spawnError(error) {
    if (error && error.code === 'ENOENT') {
      return new RunnerError('ENOENT', `Shell not found: ${this.shell}`, { details: { shell: this.shell } });
    }
    return new RunnerError('EINTERNAL', error && error.message ? error.message : 'Failed to start shell');
  }

  _writePreamble() {
    const family = shellFamily(this.shell);
    try {
      if (family === 'powershell') {
        this._writeRaw(
          "function prompt { '' }; $ProgressPreference = 'SilentlyContinue'; " +
            '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8' +
            this._eol,
        );
      } else if (family === 'cmd' && process.platform === 'win32') {
        this._writeRaw(`chcp 65001 >nul${this._eol}`);
      }
    } catch {
      /* best effort */
    }
  }

  _writeRaw(data) {
    if (this._ptyProc) {
      this._ptyProc.write(data);
      return;
    }
    if (!this._child || !this._child.stdin || this._child.stdin.destroyed) {
      throw new RunnerError('ENOTFOUND', 'Session stdin is closed');
    }
    this._child.stdin.write(data);
  }

  _endStdin() {
    try {
      this._child?.stdin?.end();
    } catch {
      /* already closed */
    }
  }

  async exec({
    argv,
    command,
    cwd,
    env,
    timeoutMs,
    stdin,
    execId,
    onFrame,
    onExit,
  } = {}) {
    if (this.state === 'closed') throw new RunnerError('ENOTFOUND', 'Session is closed');
    if (this._current) throw new RunnerError('ECONFLICT', 'Session is busy with another exec');

    let commandText;
    if (Array.isArray(argv)) {
      if (argv.length === 0) throw new RunnerError('EINVAL', 'argv is empty');
      for (const arg of argv) {
        if (typeof arg !== 'string') throw new RunnerError('EINVAL', 'argv entries must be strings');
      }
      commandText = argv.map((arg) => quoteForShell(this.shell, arg)).join(' ');
    } else if (typeof command === 'string' && command.trim()) {
      commandText = command;
    } else {
      throw new RunnerError('EINVAL', 'exec requires argv or command');
    }

    const envPatch = env === undefined || env === null ? {} : sanitizeEnv(env);
    let targetCwd = this.cwd;
    if (cwd !== undefined && cwd !== null) {
      if (typeof cwd !== 'string' || !cwd.trim()) throw new RunnerError('EINVAL', 'cwd must be a string');
      targetCwd = path.resolve(cwd);
      let stat;
      try {
        stat = fs.statSync(targetCwd);
      } catch {
        throw new RunnerError('ENOENT', `Working directory does not exist: ${targetCwd}`);
      }
      if (!stat.isDirectory()) throw new RunnerError('EINVAL', `Not a directory: ${targetCwd}`);
    }

    const sentinelId = execId ? String(execId).replace(/[^A-Za-z0-9_-]/g, '') : ulid();
    const marker = `__ARBITER_EXIT_${sentinelId}__:`;
    const parts = [];
    const needsCd = Boolean(cwd) || targetCwd !== this.cwd;
    if (needsCd) parts.push(cdCommand(this.shell, targetCwd));
    for (const [key, value] of Object.entries(envPatch)) parts.push(setEnvCommand(this.shell, key, value));

    let wrapped;
    let stdinFile = null;
    if (typeof stdin === 'string' && stdin.length) {
      const dir = this.tempDir || os.tmpdir();
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        stdinFile = path.join(dir, `stdin-${sentinelId}.txt`);
        fs.writeFileSync(stdinFile, stdin, { encoding: 'utf8', mode: 0o600 });
      } catch {
        stdinFile = null;
      }
    }
    wrapped = stdinFile
      ? wrapWithStdin(this.shell, commandText, marker, stdinFile)
      : wrapCommand(this.shell, commandText, marker);
    if (parts.length) wrapped = `${joinStatements(this.shell, parts)}${shellFamily(this.shell) === 'cmd' ? ' & ' : '; '}${wrapped}`;

    const cur = {
      id: sentinelId,
      marker,
      buffer: '',
      startedAt: this.now(),
      onFrame: typeof onFrame === 'function' ? onFrame : null,
      onExit: typeof onExit === 'function' ? onExit : null,
      waiters: [],
      resolve: null,
      timer: null,
      graceTimer: null,
      forceTimer: null,
      pendingReason: null,
      pendingSignal: null,
      done: false,
    };
    const promise = new Promise((resolve) => {
      cur.resolve = resolve;
    });
    this._current = cur;
    this.state = 'busy';

    if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
      cur.timer = setTimeout(() => {
        cur.pendingReason = 'timeout';
        this._escalate('TERM', this.graceMs);
      }, Math.max(1, Math.trunc(Number(timeoutMs))));
      cur.timer.unref?.();
    }

    this.cwd = targetCwd;
    this.env = { ...this.env, ...envPatch };

    try {
      this._writeRaw(`${wrapped}${this._eol}`);
    } catch (error) {
      this._finish(cur, {
        exit_code: null,
        signal: null,
        reason: 'spawn_failed',
        error: { code: error.code || 'EINTERNAL', message: error.message },
      });
    }

    return promise.then((result) => {
      // A lone `cd`/`Set-Location` really does move the persistent shell; keep
      // the reported state in step so snapshot/restore are honest. Compound
      // commands are deliberately not guessed at.
      if (result && result.exit_code === 0) {
        const target = navigateTarget(commandText, this.shell, this.cwd);
        if (target) this.cwd = target;
      }
      return result;
    });
  }

  write(data, { eof = false } = {}) {
    if (this.state === 'closed') throw new RunnerError('ENOTFOUND', 'Session is closed');
    if (data !== undefined && data !== null) {
      if (typeof data !== 'string') throw new RunnerError('EINVAL', 'stdin data must be a string');
      if (data) this._writeRaw(data);
    }
    if (eof) this._endStdin();
    return { ok: true, session_id: this.id, eof: Boolean(eof) };
  }

  signal(sig, { graceMs } = {}) {
    if (this.state === 'closed') return null;
    const normalized = ['TERM', 'INT', 'KILL'].includes(String(sig).toUpperCase())
      ? String(sig).toUpperCase()
      : 'TERM';
    const cur = this._current;
    if (!cur) {
      this._escalate(normalized, graceMs);
      return { signal: normalized, reason: 'signaled', active: false };
    }
    cur.pendingReason = 'signaled';
    const wait = new Promise((resolve) => {
      cur.waiters.push(resolve);
    });
    this._escalate(normalized, graceMs);
    return wait;
  }

  info() {
    return {
      session_id: this.id,
      id: this.id,
      shell: this.shell,
      cwd: this.cwd,
      env: { ...this.env },
      state: this.state,
      pid: this.pid,
      pty: this.pty,
      created_at: new Date(this.createdAt).toISOString(),
      source: this.source,
    };
  }

  async snapshot() {
    return {
      cwd: this.cwd,
      env: { ...this.env },
      shell: this.shell,
      created_at: new Date(this.createdAt).toISOString(),
      state: this.state,
    };
  }

  async restore(snapshot) {
    if (!isPlainObject(snapshot)) throw new RunnerError('EINVAL', 'snapshot must be an object');
    const targetCwd = typeof snapshot.cwd === 'string' && snapshot.cwd ? path.resolve(snapshot.cwd) : this.cwd;
    const targetEnv = snapshot.env === undefined ? this.env : { ...this.env, ...cloneEnv(snapshot.env) };
    await this._applyState(targetCwd, targetEnv, false);
    return this.info();
  }

  async reset() {
    await this._applyState(this._baselineCwd, this._baselineEnv, true);
    return this.info();
  }

  async _applyState(targetCwd, targetEnv, unsetExtra) {
    if (this.state === 'closed') throw new RunnerError('ENOTFOUND', 'Session is closed');
    const target = targetEnv || {};
    const parts = [cdCommand(this.shell, targetCwd)];
    // Only touch variables whose value actually changed. Re-setting the whole
    // inherited environment would fail on Windows-only names and is wasteful.
    for (const [key, value] of Object.entries(target)) {
      if (this.env[key] === value) continue;
      const line = setEnvCommand(this.shell, key, value);
      if (line) parts.push(line);
    }
    if (unsetExtra) {
      for (const key of Object.keys(this.env)) {
        if (key in target) continue;
        const line = unsetEnvCommand(this.shell, key);
        if (line) parts.push(line);
      }
    }
    const defaultTimeout = Number.isFinite(Number(runnerConfig(this.config).defaultTimeoutMs))
      ? Number(runnerConfig(this.config).defaultTimeoutMs)
      : 30_000;
    await this.exec({
      command: joinStatements(this.shell, parts),
      timeoutMs: Math.min(30_000, Math.max(1_000, defaultTimeout)),
    });
    this.cwd = targetCwd;
    this.env = { ...target };
    return this.info();
  }

  async close({ graceMs, keepArtifacts } = {}) {
    if (keepArtifacts === true) this._keepArtifacts = true;
    if (!this._closePromise) {
      this._closePromise = this._doClose(graceMs);
      this._closeResult = await this._closePromise;
    } else {
      await this._closePromise;
    }
    return this._closeResult;
  }

  async _doClose(graceMs) {
    const grace = Number.isFinite(Number(graceMs)) ? Math.max(0, Number(graceMs)) : this.graceMs;
    if (this.state === 'closed') {
      this._cleanup();
      return { session: this.info(), exit: this._exited };
    }
    if (this._current && !this._current.pendingReason) this._current.pendingReason = 'canceled';
    try {
      this._writeRaw(`exit${this._eol}`);
    } catch {
      /* stdin may already be gone */
    }
    this._endStdin();
    let closed = await this._waitClose(grace);
    if (!closed) {
      this._forceKill();
      closed = await this._waitClose(2_000);
    }
    if (!closed) {
      if (this._current) {
        this._finish(this._current, { exit_code: null, signal: 'KILL', reason: 'signaled' });
      }
      this.state = 'closed';
    }
    this._cleanup();
    return { session: this.info(), exit: this._exited };
  }

  _waitClose(ms) {
    if (this.state === 'closed') return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const index = this._closeWaiters.indexOf(finish);
        if (index >= 0) this._closeWaiters.splice(index, 1);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, ms));
      timer.unref?.();
      this._closeWaiters.push(finish);
    });
  }

  _onStdout(data) {
    if (!data) return;
    const cur = this._current;
    if (!cur) return;
    cur.buffer += data;
    const marker = cur.marker;
    const index = cur.buffer.indexOf(marker);
    if (index < 0) {
      const keep = marker.length + 64;
      if (cur.buffer.length > keep) {
        const emit = cur.buffer.slice(0, cur.buffer.length - keep);
        cur.buffer = cur.buffer.slice(cur.buffer.length - keep);
        this._emitFrame(cur, 'stdout', emit);
      }
      return;
    }
    const after = index + marker.length;
    const newline = cur.buffer.indexOf('\n', after);
    if (newline < 0 && cur.buffer.length - after < 64) return;
    const parsed = this._parseSentinel(cur);
    if (!parsed) return;
    this._emitFrame(cur, 'stdout', parsed.before);
    this._finish(cur, { exit_code: parsed.code, signal: null, reason: 'exited' });
  }

  _parseSentinel(cur) {
    const index = cur.buffer.indexOf(cur.marker);
    if (index < 0) return null;
    const after = index + cur.marker.length;
    const newline = cur.buffer.indexOf('\n', after);
    const end = newline < 0 ? cur.buffer.length : newline;
    const raw = cur.buffer.slice(after, end).replace(/\r$/, '').trim();
    const before = cur.buffer.slice(0, index);
    const code = raw === '' ? 0 : Number.parseInt(raw, 10);
    return { code: Number.isFinite(code) ? code : 0, before };
  }

  _onStderr(data) {
    if (!data) return;
    const cur = this._current;
    if (!cur) return;
    this._emitFrame(cur, 'stderr', data);
  }

  _emitFrame(cur, stream, data) {
    if (!data) return;
    if (!cur.onFrame) return;
    try {
      cur.onFrame({ session_id: this.id, stream, data, bytes: byteLength(data) });
    } catch {
      /* consumer callbacks must not break the session */
    }
  }

  _finish(cur, payload) {
    if (cur.done) return;
    cur.done = true;
    clearTimeout(cur.timer);
    clearTimeout(cur.graceTimer);
    clearTimeout(cur.forceTimer);
    if (this._current === cur) this._current = null;
    if (this.state === 'busy') this.state = 'ready';
    const result = {
      exit_code: payload.exit_code === undefined ? null : payload.exit_code,
      signal: cur.pendingSignal || payload.signal || null,
      reason: payload.reason || 'exited',
      duration_ms: Math.max(0, this.now() - cur.startedAt),
    };
    if (payload.error) result.error = payload.error;
    if (cur.onExit) {
      try {
        cur.onExit(result);
      } catch {
        /* ignore */
      }
    }
    for (const waiter of cur.waiters) {
      try {
        waiter(result);
      } catch {
        /* ignore */
      }
    }
    cur.waiters = [];
    cur.resolve?.(result);
  }

  _onClose(code, signal) {
    this._exited = { exit_code: code ?? null, signal: signal ?? null };
    this.state = 'closed';
    const cur = this._current;
    if (cur) {
      const parsed = this._parseSentinel(cur);
      if (parsed) {
        this._emitFrame(cur, 'stdout', parsed.before);
        this._finish(cur, { exit_code: parsed.code, signal: null, reason: 'exited' });
      } else {
        const reason = cur.pendingReason || (signal ? 'signaled' : 'exited');
        this._finish(cur, { exit_code: code ?? null, signal: signal ?? null, reason });
      }
    }
    for (const waiter of this._closeWaiters.splice(0)) {
      try {
        waiter(true);
      } catch {
        /* ignore */
      }
    }
    if (!this._keepArtifacts) this._cleanup();
  }

  _sendSignal(sig) {
    if (this._ptyProc) {
      try {
        this._ptyProc.kill(sig === 'KILL' ? undefined : sig);
      } catch {
        /* already gone */
      }
      return;
    }
    const child = this._child;
    if (!child) return;
    // Windows has no graceful SIGTERM: killing cmd leaves its children alive,
    // so the tree is terminated here. The grace timer still applies for the
    // close handshake.
    if (process.platform === 'win32' || sig === 'KILL') {
      this._forceKill();
      return;
    }
    try {
      child.kill(sig);
    } catch {
      /* already gone */
    }
  }

  _forceKill() {
    if (this._ptyProc) {
      try {
        this._ptyProc.kill();
      } catch {
        /* ignore */
      }
      return;
    }
    const child = this._child;
    if (process.platform === 'win32' && this.pid) {
      try {
        spawnSync('taskkill.exe', ['/PID', String(this.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5_000,
        });
      } catch {
        /* fall through to child.kill */
      }
    }
    try {
      child?.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }

  _escalate(sig, graceMs) {
    const cur = this._current;
    const grace = Number.isFinite(Number(graceMs)) ? Math.max(0, Number(graceMs)) : this.graceMs;
    if (cur && !cur.pendingReason) cur.pendingReason = 'signaled';
    if (cur && !cur.pendingSignal) cur.pendingSignal = sig;
    if (sig === 'KILL') this._forceKill();
    else {
      this._sendSignal(sig);
      if (cur && !cur.graceTimer) {
        cur.graceTimer = setTimeout(() => this._forceKill(), grace);
        cur.graceTimer.unref?.();
      }
    }
    if (cur && !cur.forceTimer) {
      cur.forceTimer = setTimeout(() => {
        this._finish(cur, { exit_code: null, signal: sig, reason: cur.pendingReason || 'signaled' });
      }, grace + 1_500);
      cur.forceTimer.unref?.();
    }
  }

  _cleanup() {
    if (this._keepArtifacts || !this.tempDir) return;
    try {
      fs.rmSync(this.tempDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

export class SessionRegistry extends EventEmitter {
  constructor({ config = null, logger = null, now = Date.now } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : Date.now;
    this.sessions = new Map();
    this.ptyAvailable = false;
    this._ptyChecked = false;
    this._ptyModule = null;
  }

  _runner() {
    return runnerConfig(this.config);
  }

  defaultShell() {
    if (process.platform === 'win32') return 'powershell';
    const shells = availableShells();
    if (shells.includes('bash')) return 'bash';
    return shells[0] || 'sh';
  }

  async detectPty() {
    if (this._ptyChecked) return this.ptyAvailable;
    this._ptyChecked = true;
    try {
      const mod = await import('node-pty');
      const spawnFn = typeof mod.spawn === 'function' ? mod.spawn : mod.default?.spawn;
      if (typeof spawnFn === 'function') {
        this._ptyModule = mod;
        this.ptyAvailable = true;
      }
    } catch {
      this.ptyAvailable = false;
    }
    return this.ptyAvailable;
  }

  async create({ session_id, shell, cwd, env, pty, cols, rows, source } = {}) {
    const id = session_id === undefined || session_id === null || session_id === '' ? ulid() : session_id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new RunnerError('EINVAL', 'session_id must be 1-64 characters of A-Z a-z 0-9 _ -');
    }
    const existing = this.sessions.get(id);
    if (existing && existing.state !== 'closed') {
      throw new RunnerError('ECONFLICT', `Session already exists: ${id}`);
    }

    const runner = this._runner();
    const requestedShell = shell === undefined || shell === null ? this.defaultShell() : String(shell).toLowerCase();
    const allowed = process.platform === 'win32' ? WINDOWS_SHELLS : POSIX_SHELLS;
    if (!allowed.has(requestedShell)) {
      throw new RunnerError('EUNSUPPORTED', `Shell not supported on this platform: ${requestedShell}`);
    }

    const active = [...this.sessions.values()].filter((session) => session.state !== 'closed');
    const maxSessions = Number.isFinite(Number(runner.maxSessions)) ? Number(runner.maxSessions) : 8;
    if (active.length >= maxSessions) {
      throw new RunnerError('ERANGE', `Maximum ${maxSessions} sessions reached`, {
        hint: 'Close a session before creating another.',
      });
    }

    const base = baseEnv();
    if (process.platform !== 'win32' && !base.LANG) {
      base.LANG = 'C.UTF-8';
      base.LC_ALL = base.LC_ALL || 'C.UTF-8';
    }
    const mergedEnv = { ...base, ...sanitizeEnv(env) };

    const requestedCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd) : process.cwd();
    let stat;
    try {
      stat = fs.statSync(requestedCwd);
    } catch {
      throw new RunnerError('ENOENT', `Working directory does not exist: ${requestedCwd}`);
    }
    if (!stat.isDirectory()) throw new RunnerError('EINVAL', `Not a directory: ${requestedCwd}`);

    const wantPty = pty === true || (pty === undefined && runner.pty === 'on');
    const ptyOff = pty === false || (pty === undefined && runner.pty === 'off');
    let usePty = false;
    if (wantPty && !ptyOff) {
      const available = await this.detectPty();
      if (!available) {
        throw new RunnerError('EUNSUPPORTED', 'PTY support is not available; node-pty is not installed');
      }
      usePty = true;
    }

    const tempDir = path.join(sessionRoot(this.config), id);
    try {
      fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new RunnerError('EACCES', `Cannot create session directory: ${error.message}`);
    }

    const session = new ShellSession({
      id,
      shell: requestedShell,
      cwd: requestedCwd,
      env: mergedEnv,
      pty: usePty,
      cols: Number.isFinite(Number(cols)) ? Number(cols) : 80,
      rows: Number.isFinite(Number(rows)) ? Number(rows) : 24,
      tempDir,
      config: this.config,
      logger: this.logger,
      now: this.now,
      source: source ?? null,
      ptyModule: usePty ? this._ptyModule : null,
    });
    try {
      await session.start();
    } catch (error) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      throw error instanceof RunnerError ? error : new RunnerError('EINTERNAL', error.message);
    }

    this.sessions.set(id, session);
    const info = session.info();
    this.emit('create', info);
    return info;
  }

  get(id) {
    if (typeof id !== 'string' || !id) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.state === 'closed') {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  list() {
    const out = [];
    for (const [id, session] of [...this.sessions]) {
      if (session.state === 'closed') {
        this.sessions.delete(id);
        continue;
      }
      out.push(session.info());
    }
    return out;
  }

  has(id) {
    return this.get(id) !== null;
  }

  _require(id) {
    const session = this.get(id);
    if (!session) throw new RunnerError('ENOTFOUND', `Session not found: ${id}`);
    return session;
  }

  async detach(id) {
    const session = this._require(id);
    if (session.state !== 'busy') session.state = 'detached';
    return session.info();
  }

  async resume(id) {
    const session = this._require(id);
    if (session.state === 'detached') session.state = 'ready';
    return session.info();
  }

  async reset(id) {
    return this._require(id).reset();
  }

  async snapshot(id) {
    return this._require(id).snapshot();
  }

  async restore(id, snapshot) {
    return this._require(id).restore(snapshot);
  }

  async kill(id, { graceMs, keepArtifacts } = {}) {
    const session = this.sessions.get(id);
    if (!session) return { session: null, exit: null };
    const result = await session.close({ graceMs, keepArtifacts });
    this.sessions.delete(id);
    this.emit('close', { session_id: id, exit: result.exit });
    return result;
  }

  async shutdown() {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map((session) => session.close({ graceMs: 250 })));
  }
}
