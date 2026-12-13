#!/usr/bin/env node
/**
 * Arbiter MCP server (stdio).
 *
 * This is a thin MCP bridge to the already-running Arbiter service, so every
 * command still appears in the control panel / extension approval UI and is
 * covered by the global emergency stop. It never executes commands itself.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { WebSocket } from 'ws';
import { Config, APP_VERSION, ROOT_DIR } from '../config.js';
import { createLogger } from '../logger.js';

const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const APPROVAL_WAIT_MS = Number(process.env.ARBITER_MCP_APPROVAL_WAIT_MS || 120_000);
const AUTOSTART = process.env.ARBITER_MCP_AUTOSTART !== '0';
const MAX_TOOL_TEXT = 200_000;

const logger = createLogger({ name: 'arbiter-mcp', file: null, level: 'info', stream: process.stderr });

function clampText(value, max = MAX_TOOL_TEXT) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[truncated ${text.length - max} characters]`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

class ServiceClient {
  constructor({ port, token, logger: log }) {
    this.url = `ws://127.0.0.1:${port}/ws`;
    this.token = token;
    this.logger = log;
    this.ws = null;
    this.ready = false;
    this.connecting = null;
    this.pending = new Map();
    this.serverInfo = null;
    this.capabilities = [];
    this.sessionBuffers = new Map();
  }

  async connect() {
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.#doConnect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async #doConnect() {
    const ws = new WebSocket(this.url, { maxPayload: 16 * 1024 * 1024, handshakeTimeout: 5_000 });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to Arbiter')), 6_000);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    this.ws = ws;
    ws.on('message', (data) => this.#onMessage(data));
    ws.on('close', () => {
      this.ready = false;
      this.#failAll('Arbiter service connection closed');
    });
    ws.on('error', (error) => this.logger.debug('mcp websocket error', error.message));

    const handshake = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Arbiter handshake timed out')), 6_000);
      const onMessage = (data) => {
        try {
          const msg = JSON.parse(data.toString('utf8'));
          if (msg.type === 'hello.ok') {
            clearTimeout(timer);
            ws.off('message', onMessage);
            this.serverInfo = msg.server;
            this.capabilities = msg.capabilities || [];
            resolve();
          } else if (msg.type === 'hello.error') {
            clearTimeout(timer);
            ws.off('message', onMessage);
            reject(new Error(msg.message || 'Arbiter rejected the token'));
          }
        } catch {
          /* ignore */
        }
      };
      ws.on('message', onMessage);
      ws.send(JSON.stringify({
        type: 'hello',
        v: 1,
        role: 'cli',
        clientId: `mcp-${randomUUID().slice(0, 8)}`,
        token: this.token,
        client: { name: 'Arbiter MCP', version: APP_VERSION },
      }));
    });
    await handshake;
    this.ready = true;
    this.logger.info(`connected to Arbiter at ${this.url}`);
  }

  #onMessage(data) {
    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    const id = message.requestId || message.opId || message.sessionId;
    if (id && this.pending.has(id)) {
      const entry = this.pending.get(id);
      switch (message.type) {
        case 'approval.request':
          entry.approvalId = message.approvalId;
          entry.approval = message;
          this.logger.info(`approval required: ${message.approvalId}`, {
            command: message.command || message.path,
          });
          return;
        case 'exec.output':
          if (message.stream === 'stderr') entry.stderr += message.data || '';
          else entry.stdout += message.data || '';
          return;
        case 'exec.started':
          entry.pid = message.pid;
          return;
        case 'session.queued':
          entry.approvalId = message.approvalId;
          return;
        case 'session.started':
          entry.pid = message.pid;
          this.#resolve(id, { status: 'started', ...message });
          return;
        case 'exec.exit':
          this.#resolve(id, {
            status: 'exited',
            code: message.code,
            signal: message.signal,
            timedOut: message.timedOut,
            cancelled: message.cancelled,
            durationMs: message.durationMs,
            truncated: message.truncated,
            pid: message.pid,
            stdout: entry.stdout,
            stderr: entry.stderr,
          });
          return;
        case 'exec.denied':
          this.#resolve(id, { status: 'denied', reason: message.reason, message: message.message });
          return;
        case 'exec.error':
          this.#resolve(id, { status: 'error', message: message.message });
          return;
        case 'exec.cancel.result':
          this.#resolve(id, { status: 'cancelled', ...message });
          return;
        case 'fs.result':
        case 'system.result':
          this.#resolve(id, message);
          return;
        case 'fs.list.result':
        case 'fs.read.result':
        case 'fs.stat.result':
        case 'fs.tree.result':
        case 'fs.search.result':
        case 'fs.roots.result':
        case 'project.list.result':
        case 'project.result':
        case 'system.info.result':
        case 'system.git.result':
        case 'system.processes.result':
        case 'system.ports.result':
        case 'system.screenshot.result':
        case 'system.clipboard.result':
        case 'process.kill.result':
        case 'history.list.result':
        case 'approvals.list.result':
        case 'session.list.result':
        case 'session.output.result':
        case 'session.write.result':
        case 'session.stop.result':
          this.#resolve(id, message);
          return;
        case 'fs.error':
        case 'system.error':
          this.#reject(id, new Error(message.message || 'Operation failed'));
          return;
        default:
          return;
      }
    }
    if (message.type === 'session.output' && message.sessionId) {
      const current = this.sessionBuffers.get(message.sessionId) || '';
      const next = `${current}${message.data || ''}`;
      this.sessionBuffers.set(message.sessionId, next.length > 262_144 ? next.slice(-262_144) : next);
    }
    if (message.type === 'session.exit' && message.sessionId) {
      this.logger.info(`terminal ${message.sessionId} exited (${message.code ?? 'unknown'})`);
    }
    if (message.type === 'emergency.state') {
      this.logger.info(`emergency state: ${message.engaged ? 'engaged' : 'reset'}`);
    }
    if (message.type === 'approval.resolved') {
      this.logger.info(`approval ${message.approvalId}: ${message.decision}`);
    }
  }

  #resolve(id, value) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(value);
  }

  #reject(id, error) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  #failAll(reason) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Arbiter is not connected');
    }
    this.ws.send(JSON.stringify(message));
  }

  request(message, { id, timeoutMs = 180_000 } = {}) {
    if (this.pending.has(id)) {
      return Promise.reject(new Error('Duplicate request id'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (entry?.approvalId) {
          try { this.send({ type: 'exec.cancel', requestId: id }); } catch { /* ignore */ }
          this.pending.delete(id);
          const error = new Error('approval_required');
          error.code = 'approval_required';
          error.approvalId = entry.approvalId;
          reject(error);
        } else {
          this.pending.delete(id);
          reject(new Error('Timed out waiting for Arbiter'));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, stdout: '', stderr: '', approvalId: null });
      try {
        this.send(message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async exec({ runtime, command, cwd, timeoutMs, reason }) {
    await this.connect();
    const requestId = randomUUID();
    const wait = Math.min(1_800_000, Math.max(1_000, Number(timeoutMs) || 120_000));
    return this.request({
      type: 'exec.request',
      requestId,
      runtime,
      command,
      cwd,
      timeoutMs: wait,
      reason: reason || '',
      source: { site: 'mcp' },
    }, { id: requestId, timeoutMs: wait + APPROVAL_WAIT_MS + 15_000 });
  }

  async fs(message) {
    await this.connect();
    const opId = randomUUID();
    return this.request({ ...message, opId }, { id: opId, timeoutMs: APPROVAL_WAIT_MS + 30_000 });
  }

  async sessionStart({ runtime, command, cwd, reason, title }) {
    await this.connect();
    const requestId = randomUUID();
    return this.request({
      type: 'session.start',
      requestId,
      runtime,
      command,
      cwd,
      reason: reason || '',
      title: title || '',
      source: { site: 'mcp' },
    }, { id: requestId, timeoutMs: APPROVAL_WAIT_MS + 60_000 });
  }

  sessionTail(sessionId, limit = 16_384) {
    const buffer = this.sessionBuffers.get(sessionId) || '';
    return buffer.slice(-limit);
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

const TOOLS = [
  {
    name: 'run_powershell',
    description: 'Run a PowerShell command on the user’s Windows PC. Every command requires approval in Arbiter unless the user enabled read-only auto-approval.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'PowerShell command or multi-line script' },
        cwd: { type: 'string', description: 'Working directory inside an allowed root' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 1800000 },
        reason: { type: 'string', description: 'Why this command should run' },
      },
      required: ['command'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a command. When runtime is omitted the machine default is used (bash on Linux, PowerShell on Windows). Runtimes: bash or pwsh on Linux; powershell, pwsh or cmd on Windows; node and python on both. Use runtime "http" with a "GET <url>" or "POST <url>" command for a policy-checked HTTP fetch.',
    inputSchema: {
      type: 'object',
      properties: {
        runtime: { type: 'string', enum: ['bash', 'powershell', 'pwsh', 'cmd', 'node', 'python', 'http'] },
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 1800000 },
        reason: { type: 'string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'list_files',
    description: 'List a folder inside the allowed roots.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the allowed roots. Supports optional 1-based line ranges.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        max_bytes: { type: 'integer', minimum: 1, maximum: 2097152 },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    },
  },
  {
    name: 'tree_files',
    description: 'Show a bounded folder tree inside the allowed roots, skipping node_modules and .git by default.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        depth: { type: 'integer', minimum: 0, maximum: 8 },
        max_entries: { type: 'integer', minimum: 1, maximum: 2000 },
        include_hidden: { type: 'boolean' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_files',
    description: 'Search text or regex across files inside the allowed roots.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        query: { type: 'string' },
        regex: { type: 'boolean' },
        case_sensitive: { type: 'boolean' },
        include: { type: 'string', description: 'Optional comma-separated glob filters like *.js,*.ts' },
        max_results: { type: 'integer', minimum: 1, maximum: 2000 },
        context_lines: { type: 'integer', minimum: 0, maximum: 5 },
      },
      required: ['path', 'query'],
    },
  },
  {
    name: 'patch_file',
    description: 'Make surgical find/replace edits in an existing UTF-8 file. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string' },
              replace: { type: 'string' },
              all: { type: 'boolean' },
            },
            required: ['find', 'replace'],
          },
        },
      },
      required: ['path', 'edits'],
    },
  },
  {
    name: 'copy_path',
    description: 'Copy a file or folder inside the allowed roots. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
  },
  {
    name: 'write_file',
    description: 'Write a text file. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        create_dirs: { type: 'boolean' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'make_directory',
    description: 'Create a folder. Requires approval in Arbiter.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'move_path',
    description: 'Move or rename a file/folder. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
  },
  {
    name: 'delete_path',
    description: 'Delete a file or folder. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, recursive: { type: 'boolean' } },
      required: ['path'],
    },
  },
  {
    name: 'list_projects',
    description: 'List configured allowed roots and projects.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'system_info',
    description: 'Get Windows, CPU, memory, Node, and PowerShell information.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'recent_commands',
    description: 'Get recent approved/denied commands and file operations.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } } },
  },
  {
    name: 'get_approvals',
    description: 'List actions currently waiting for user approval.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cancel_command',
    description: 'Cancel a running command or pending approval by request id.',
    inputSchema: { type: 'object', properties: { request_id: { type: 'string' } }, required: ['request_id'] },
  },
  {
    name: 'emergency_stop',
    description: 'Engage the global emergency stop, killing every running process and blocking new work.',
    inputSchema: { type: 'object', properties: { reason: { type: 'string' } } },
  },
  {
    name: 'reset_emergency_stop',
    description: 'Reset the global emergency stop so new work can run.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'start_terminal',
    description: 'Start a persistent interactive terminal session (dev server, REPL, watcher). Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: {
        runtime: { type: 'string', enum: ['bash', 'powershell', 'pwsh', 'cmd', 'node', 'python'] },
        command: { type: 'string', description: 'Label or purpose for this terminal' },
        cwd: { type: 'string' },
        title: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'write_terminal',
    description: 'Send input to a running persistent terminal session.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        data: { type: 'string' },
        newline: { type: 'boolean' },
      },
      required: ['session_id', 'data'],
    },
  },
  {
    name: 'read_terminal',
    description: 'Read recent stdout/stderr from a persistent terminal session.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        limit: { type: 'integer', minimum: 1024, maximum: 524288 },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'stop_terminal',
    description: 'Stop a running persistent terminal session.',
    inputSchema: {
      type: 'object',
      properties: { session_id: { type: 'string' }, reason: { type: 'string' } },
      required: ['session_id'],
    },
  },
  {
    name: 'list_terminals',
    description: 'List active persistent terminal sessions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'git_status',
    description: 'Inspect branch, changed files, diff stat, and recent commits of a Git repository inside allowed roots.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'list_processes',
    description: 'List running Windows processes sorted by memory.',
    inputSchema: {
      type: 'object',
      properties: { filter: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 300 } },
    },
  },
  {
    name: 'list_ports',
    description: 'List listening TCP ports and their owning process IDs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'kill_process',
    description: 'Terminate a Windows process by PID or name. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { pid: { type: 'integer' }, name: { type: 'string' }, force: { type: 'boolean' } },
    },
  },
  {
    name: 'take_screenshot',
    description: 'Capture the desktop screen as a PNG image. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { all_screens: { type: 'boolean' } },
    },
  },
  {
    name: 'read_clipboard',
    description: 'Read the Windows clipboard text. Requires approval in Arbiter.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'write_clipboard',
    description: 'Write text to the Windows clipboard. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { content: { type: 'string' } },
      required: ['content'],
    },
  },
  {
    name: 'open_target',
    description: 'Open a file, folder, or URL with its default Windows app. Requires approval in Arbiter.',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: clampText(text) }], ...(isError ? { isError: true } : {}) };
}

function formatExec(result) {
  if (!result) return 'No result returned.';
  if (result.status === 'denied') {
    return `The command did not run. Reason: ${result.reason || 'denied'}.` +
      (result.message ? `\n${result.message}` : '');
  }
  if (result.status === 'error') return `The command failed to start: ${result.message}`;
  const lines = [
    `Exit code: ${result.code ?? 'unknown'}`,
    `Duration: ${result.durationMs ?? 'unknown'} ms`,
    `Timed out: ${result.timedOut ? 'yes' : 'no'}`,
    `Cancelled: ${result.cancelled ? 'yes' : 'no'}`,
    `Truncated: ${result.truncated ? 'yes' : 'no'}`,
  ];
  if (result.stdout) lines.push('', '--- stdout ---', result.stdout);
  if (result.stderr) lines.push('', '--- stderr ---', result.stderr);
  return lines.join('\n');
}

function formatApprovalError(error) {
  if (error.code === 'approval_required') {
    return `Approval required. The action did not run because nobody approved it within ${Math.round(APPROVAL_WAIT_MS / 1000)} seconds.\n` +
      `Approval id: ${error.approvalId}\n` +
      'Open the Arbiter control panel to approve, then retry the tool call.';
  }
  return `Arbiter error: ${error.message}`;
}

async function callTool(client, name, args = {}) {
  switch (name) {
    case 'run_powershell':
    case 'run_command': {
      // run_command with no runtime lets the service pick this machine's default
      // (bash on Linux, PowerShell on Windows).
      const runtime = name === 'run_powershell' ? 'powershell' : (args.runtime || undefined);
      if (!args.command || typeof args.command !== 'string') throw new Error('command is required');
      const result = await client.exec({
        runtime,
        command: args.command,
        cwd: args.cwd,
        timeoutMs: args.timeout_ms,
        reason: args.reason,
      });
      return textResult(formatExec(result), result.status !== 'exited' || result.code !== 0);
    }
    case 'list_files': {
      if (!args.path) throw new Error('path is required');
      const result = await client.fs({ type: 'fs.list', path: args.path });
      const entries = (result.entries || []).map((entry) => {
        const suffix = entry.type === 'directory' ? '/' : '';
        return `${entry.type.padEnd(9)} ${formatBytes(entry.size).padStart(10)}  ${entry.name}${suffix}`;
      });
      return textResult(`${result.path}\n\n${entries.join('\n') || '(empty)'}`);
    }
    case 'read_file': {
      if (!args.path) throw new Error('path is required');
      const result = await client.fs({
        type: 'fs.read',
        path: args.path,
        maxBytes: args.max_bytes,
        startLine: args.start_line,
        endLine: args.end_line,
      });
      if (result.encoding === 'binary') {
        return textResult(`${result.path} is a binary file (${formatBytes(result.size)}).`, true);
      }
      const rangeInfo = result.range ? `\nLines: ${result.range.startLine}-${result.range.endLine} of ${result.totalLines}` : '';
      return textResult(
        `Path: ${result.path}\nSize: ${formatBytes(result.size)}${rangeInfo}\nTruncated: ${result.truncated ? 'yes' : 'no'}\n\n${result.content}`,
      );
    }
    case 'tree_files': {
      if (!args.path) throw new Error('path is required');
      const result = await client.fs({
        type: 'fs.tree',
        path: args.path,
        depth: args.depth,
        maxEntries: args.max_entries,
        includeHidden: Boolean(args.include_hidden),
      });
      const lines = (result.entries || []).map((entry) => {
        const indent = '  '.repeat(entry.depth || 0);
        const suffix = entry.type === 'directory' ? '/' : '';
        return `${indent}${entry.name}${suffix}`;
      });
      return textResult(`${result.path}\n\n${lines.join('\n') || '(empty)'}${result.truncated ? '\n\n[truncated]' : ''}`);
    }
    case 'search_files': {
      if (!args.path || !args.query) throw new Error('path and query are required');
      const result = await client.fs({
        type: 'fs.search',
        path: args.path,
        query: args.query,
        regex: Boolean(args.regex),
        caseSensitive: Boolean(args.case_sensitive),
        include: args.include,
        maxResults: args.max_results,
        contextLines: args.context_lines,
      });
      const lines = (result.matches || []).map((match) => `${match.relative}:${match.line}:${match.column}  ${match.text}`);
      return textResult(
        `Matches: ${result.totalMatches} across ${result.filesSearched} files${result.truncated ? ' (truncated)' : ''}\n\n${lines.join('\n') || '(no matches)'}`,
      );
    }
    case 'patch_file': {
      if (!args.path) throw new Error('path is required');
      if (!Array.isArray(args.edits)) throw new Error('edits array is required');
      const result = await client.fs({ type: 'fs.patch', path: args.path, edits: args.edits });
      return textResult(result.ok ? `${result.message || 'Patched'}: ${result.path}` : `Not patched: ${result.message}`, !result.ok);
    }
    case 'copy_path': {
      if (!args.from || !args.to) throw new Error('from and to are required');
      const result = await client.fs({ type: 'fs.copy', from: args.from, to: args.to });
      return textResult(result.ok ? `${result.message || 'Copied'}: ${result.path} -> ${result.targetPath}` : `Not copied: ${result.message}`, !result.ok);
    }
    case 'write_file': {
      if (!args.path) throw new Error('path is required');
      if (typeof args.content !== 'string') throw new Error('content is required');
      const result = await client.fs({
        type: 'fs.write',
        path: args.path,
        content: args.content,
        createDirs: Boolean(args.create_dirs),
      });
      return textResult(result.ok ? `${result.message || 'Written'}: ${result.path}` : `Not written: ${result.message}`, !result.ok);
    }
    case 'make_directory': {
      if (!args.path) throw new Error('path is required');
      const result = await client.fs({ type: 'fs.mkdir', path: args.path });
      return textResult(result.ok ? `${result.message || 'Created'}: ${result.path}` : `Not created: ${result.message}`, !result.ok);
    }
    case 'move_path': {
      if (!args.from || !args.to) throw new Error('from and to are required');
      const result = await client.fs({ type: 'fs.move', from: args.from, to: args.to });
      return textResult(result.ok ? `${result.message || 'Moved'}: ${result.path} -> ${result.targetPath}` : `Not moved: ${result.message}`, !result.ok);
    }
    case 'delete_path': {
      if (!args.path) throw new Error('path is required');
      const result = await client.fs({ type: 'fs.delete', path: args.path, recursive: Boolean(args.recursive) });
      return textResult(result.ok ? `${result.message || 'Deleted'}: ${result.path}` : `Not deleted: ${result.message}`, !result.ok);
    }
    case 'list_projects': {
      const result = await client.fs({ type: 'fs.roots' });
      const roots = (result.roots || []).map((root) => `root      ${root.path}`);
      const projects = (result.projects || []).map((project) => `project   ${project.name}  ${project.path}`);
      return textResult([...roots, ...projects].join('\n') || 'No roots configured');
    }
    case 'system_info': {
      const result = await client.fs({ type: 'system.info' });
      return textResult(JSON.stringify(result.info, null, 2));
    }
    case 'recent_commands': {
      const result = await client.fs({ type: 'history.list', limit: args.limit || 25 });
      const entries = (result.entries || []).map((entry) =>
        `${new Date(entry.ts).toISOString()}  ${String(entry.kind).padEnd(5)} ${String(entry.status).padEnd(12)} ${entry.command || entry.path || ''}`);
      return textResult(entries.join('\n') || 'No recent entries');
    }
    case 'get_approvals': {
      const result = await client.fs({ type: 'approvals.list' });
      const approvals = (result.approvals || []).map((approval) =>
        `${approval.approvalId}  ${approval.kind}  ${approval.command || approval.path || ''}`);
      return textResult(approvals.join('\n') || 'No pending approvals');
    }
    case 'cancel_command': {
      if (!args.request_id) throw new Error('request_id is required');
      await client.connect();
      const result = await client.request(
        { type: 'exec.cancel', requestId: args.request_id },
        { id: args.request_id, timeoutMs: 10_000 },
      );
      return textResult(JSON.stringify(result));
    }
    case 'emergency_stop': {
      await client.connect();
      client.send({ type: 'emergency.stop', engage: true, reason: args.reason || 'MCP emergency stop' });
      return textResult('Emergency stop engaged. All running processes were killed; new work is blocked until reset.');
    }
    case 'reset_emergency_stop': {
      await client.connect();
      client.send({ type: 'emergency.stop', engage: false, reason: 'MCP reset' });
      return textResult('Emergency stop reset.');
    }
    case 'start_terminal': {
      if (!args.command) throw new Error('command is required');
      const result = await client.sessionStart({
        runtime: args.runtime || undefined,
        command: args.command,
        cwd: args.cwd,
        title: args.title,
        reason: args.reason,
      });
      if (result.status !== 'started') {
        return textResult(`Terminal not started (${result.status}): ${result.message || result.reason || 'denied'}`, true);
      }
      return textResult(`Terminal started.\nSession id: ${result.sessionId}\nPID: ${result.pid}\nRuntime: ${result.runtime}\nCWD: ${result.cwd}`);
    }
    case 'write_terminal': {
      if (!args.session_id || typeof args.data !== 'string') throw new Error('session_id and data are required');
      await client.connect();
      const opId = randomUUID();
      const result = await client.request(
        { type: 'session.write', opId, sessionId: args.session_id, data: args.data, newline: args.newline !== false },
        { id: opId, timeoutMs: 10_000 },
      );
      return textResult(result.ok ? `Sent ${args.data.length} characters to ${args.session_id}.` : `Write failed: ${result.reason || result.message}`, !result.ok);
    }
    case 'read_terminal': {
      if (!args.session_id) throw new Error('session_id is required');
      await client.connect();
      const opId = randomUUID();
      const result = await client.request(
        { type: 'session.output', opId, sessionId: args.session_id, limit: args.limit },
        { id: opId, timeoutMs: 10_000 },
      );
      return textResult(`Session: ${result.sessionId} (${result.status})\n\n--- stdout ---\n${result.stdout || '(empty)'}${result.stderr ? `\n\n--- stderr ---\n${result.stderr}` : ''}`);
    }
    case 'stop_terminal': {
      if (!args.session_id) throw new Error('session_id is required');
      await client.connect();
      const opId = randomUUID();
      const result = await client.request(
        { type: 'session.stop', opId, sessionId: args.session_id, reason: args.reason || 'Stopped via MCP' },
        { id: opId, timeoutMs: 10_000 },
      );
      return textResult(result.ok ? `Stopping terminal ${args.session_id}.` : `Stop failed: ${result.reason}`, !result.ok);
    }
    case 'list_terminals': {
      const result = await client.fs({ type: 'session.list' });
      const lines = (result.sessions || []).map((s) => `${s.sessionId}  ${s.runtime.padEnd(10)}  pid=${s.pid}  ${s.command}`);
      return textResult(lines.join('\n') || 'No active terminals');
    }
    case 'git_status': {
      const result = await client.fs({ type: 'system.git', path: args.path });
      if (!result.ok) return textResult(result.error || 'Git unavailable', true);
      const changes = (result.changes || []).map((c) => `${c.status.padEnd(3)} ${c.path}`).join('\n') || '(clean)';
      const log = (result.log || []).map((c) => `${c.hash}  ${c.when}  ${c.subject}`).join('\n');
      return textResult(`Repo: ${result.root}\nBranch: ${result.branch}\n\nChanges:\n${changes}\n\nRecent commits:\n${log}`);
    }
    case 'list_processes': {
      const result = await client.fs({ type: 'system.processes', filter: args.filter, limit: args.limit });
      const lines = (result.processes || []).map((p) => `${String(p.pid).padStart(7)}  ${formatBytes(p.memory).padStart(9)}  ${p.name}`);
      return textResult(lines.join('\n') || 'No matching processes');
    }
    case 'list_ports': {
      const result = await client.fs({ type: 'system.ports' });
      const lines = (result.ports || []).map((p) => `${String(p.port).padStart(6)}  ${p.address.padEnd(18)}  pid=${p.pid}`);
      return textResult(lines.join('\n') || 'No listening TCP ports');
    }
    case 'kill_process': {
      const result = await client.fs({ type: 'process.kill', pid: args.pid, name: args.name, force: args.force !== false });
      return textResult(result.ok ? result.message : `Failed: ${result.message}`, !result.ok);
    }
    case 'take_screenshot': {
      const result = await client.fs({ type: 'system.screenshot', allScreens: args.all_screens !== false });
      if (!result.ok) return textResult(result.message || 'Screenshot failed', true);
      return {
        content: [
          { type: 'text', text: `Captured ${result.dimensions} (${formatBytes(result.size)}) -> ${result.path}` },
          { type: 'image', data: result.base64, mimeType: result.mime || 'image/png' },
        ],
      };
    }
    case 'read_clipboard': {
      const result = await client.fs({ type: 'system.clipboard.read' });
      return textResult(result.ok ? result.content : `Failed: ${result.message}`, !result.ok);
    }
    case 'write_clipboard': {
      if (typeof args.content !== 'string') throw new Error('content is required');
      const result = await client.fs({ type: 'system.clipboard.write', content: args.content });
      return textResult(result.ok ? result.message : `Failed: ${result.message}`, !result.ok);
    }
    case 'open_target': {
      if (!args.target) throw new Error('target is required');
      const result = await client.fs({ type: 'system.open', target: args.target });
      return textResult(result.ok ? `${result.message}: ${result.target}` : `Failed: ${result.message}`, !result.ok);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function ok(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function rpcError(id, code, message) {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolError(id, message) {
  ok(id, textResult(message, true));
}

async function main() {
  const config = new Config();
  config.load();
  const port = Number(process.env.ARBITER_PORT || config.port);
  const client = new ServiceClient({ port, token: config.token, logger });

  let initialized = false;

  async function ensureConnected() {
    try {
      await client.connect();
      return true;
    } catch (firstError) {
      if (!AUTOSTART) {
        logger.error('Arbiter is not running', firstError.message);
        return false;
      }
      logger.info('Arbiter is not running; starting it in the background');
      try {
        const child = spawn(process.execPath, [path.join(ROOT_DIR, 'src', 'index.js'), '--background'], {
          cwd: ROOT_DIR,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
        child.unref();
      } catch (error) {
        logger.error('could not start Arbiter', error.message);
        return false;
      }
      for (let attempt = 0; attempt < 24; attempt += 1) {
        await delay(500);
        try {
          await client.connect();
          return true;
        } catch {
          /* keep waiting */
        }
      }
      logger.error('Arbiter did not start in time');
      return false;
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  process.on('SIGINT', () => { client.close(); process.exit(0); });
  process.on('SIGTERM', () => { client.close(); process.exit(0); });
  rl.on('close', () => { client.close(); process.exit(0); });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      rpcError(null, -32700, 'Parse error');
      continue;
    }
    if (Array.isArray(message)) {
      rpcError(null, -32600, 'Batches are not supported');
      continue;
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    try {
      switch (method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : MCP_PROTOCOL_VERSION;
          initialized = true;
          ok(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'arbiter', version: APP_VERSION, title: 'Arbiter' },
            instructions:
              'Arbiter executes commands only after the user approves them. ' +
              'Use run_command for shell work: it defaults to bash on Linux and PowerShell on Windows ' +
              '(run_powershell is Windows-only). Never invent command output: ' +
              'the tool result contains the real stdout/stderr and exit code.',
          });
          break;
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          break;
        case 'ping':
          if (!isNotification) ok(id, {});
          break;
        case 'tools/list':
          ok(id, { tools: TOOLS });
          break;
        case 'tools/call': {
          if (!initialized) {
            rpcError(id, -32002, 'Server is not initialized');
            break;
          }
          const name = params?.name;
          const args = params?.arguments || {};
          if (!TOOLS.some((tool) => tool.name === name)) {
            rpcError(id, -32602, `Unknown tool: ${name}`);
            break;
          }
          if (!(await ensureConnected())) {
            toolError(id, 'Arbiter is not running. Start the Arbiter service (or install it) and retry.');
            break;
          }
          try {
            const result = await callTool(client, name, args);
            ok(id, result);
          } catch (error) {
            toolError(id, formatApprovalError(error));
          }
          break;
        }
        case 'resources/list':
          ok(id, { resources: [] });
          break;
        case 'prompts/list':
          ok(id, { prompts: [] });
          break;
        case 'logging/setLevel':
          if (!isNotification) ok(id, {});
          break;
        default:
          if (!isNotification) rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      logger.error('request failed', error);
      if (!isNotification) rpcError(id, -32603, error.message);
    }
  }
}

main().catch((error) => {
  logger.error('fatal', error);
  process.exit(1);
});
