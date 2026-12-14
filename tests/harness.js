import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const TMP_ROOT = path.join(ROOT, 'tests', 'tmp');

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function makeTempDir(prefix = 'arbiter-test') {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${prefix}-`));
}

export async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForHealth(port, child, logs, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Service exited with code ${child.exitCode}\n${logs.join('')}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        const health = await response.json();
        if (health.name === 'arbiter') return health;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(120);
  }
  throw new Error(`Service did not become healthy: ${lastError?.message || 'timeout'}\n${logs.join('')}`);
}

export async function startService({
  name = 'service',
  allowedRoots = [],
  autoApproveReadOnly = false,
  token = null,
  config = {},
} = {}) {
  const baseDir = makeTempDir(name);
  const workspace = path.join(baseDir, 'workspace');
  const dataDir = path.join(baseDir, 'data');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const authToken = token || randomBytes(24).toString('base64url');
  const port = await getFreePort();
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      token: authToken,
      allowedRoots: allowedRoots.length ? allowedRoots : [workspace],
      autoApproveReadOnly,
      notifications: false,
      maxConcurrent: 4,
      ...config,
    }, null, 2),
    'utf8',
  );

  const logs = [];
  const child = spawn(
    process.execPath,
    [
      path.join(ROOT, 'src', 'index.js'),
      '--port', String(port),
      '--data-dir', dataDir,
      '--no-notify',
    ],
    {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', (chunk) => logs.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => logs.push(chunk.toString('utf8')));

  const health = await waitForHealth(port, child, logs);

  return {
    child,
    port,
    token: authToken,
    dataDir,
    workspace,
    baseDir,
    logs,
    health,
    url: `ws://127.0.0.1:${port}/ws`,
    async stop() {
      if (child.exitCode !== null) return;
      if (process.platform === 'win32') {
        await new Promise((resolve) => {
          const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.once('close', resolve);
          killer.once('error', resolve);
        });
      } else {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 5_000);
          timer.unref?.();
          child.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.kill('SIGTERM');
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      }
      await delay(300);
    },
    cleanup() {
      try {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
}

export class TestClient {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.ws = null;
    this.messages = [];
    this.waiters = [];
    this.hello = null;
  }

  async connect(role = 'extension', name = 'Arbiter test client') {
    this.ws = new WebSocket(this.url, { maxPayload: 16 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket open timed out')), 5_000);
      this.ws.once('open', () => { clearTimeout(timer); resolve(); });
      this.ws.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    this.ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(message)) {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    });
    this.ws.on('close', () => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Connection closed'));
      }
    });
    const from = this.messages.length;
    this.send({
      type: 'hello',
      v: 1,
      role,
      clientId: `test-${randomBytes(4).toString('hex')}`,
      token: this.token,
      client: { name, version: '0.1.0' },
    });
    const hello = await this.waitFor(
      (message) => message.type === 'hello.ok' || message.type === 'hello.error',
      { from, label: 'hello', timeoutMs: 6_000 },
    );
    if (hello.type === 'hello.error') throw new Error(`Handshake failed: ${hello.message}`);
    this.hello = hello;
    return hello;
  }

  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('WebSocket is not open');
    this.ws.send(JSON.stringify(message));
  }

  waitFor(predicate, { from = 0, timeoutMs = 15_000, label = 'message' } = {}) {
    for (let i = from; i < this.messages.length; i += 1) {
      if (predicate(this.messages[i])) return Promise.resolve(this.messages[i]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve: null, timer: null };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for ${label}`));
      }, timeoutMs);
      waiter.timer = timer;
      waiter.resolve = (message) => {
        clearTimeout(timer);
        resolve(message);
      };
      this.waiters.push(waiter);
    });
  }

  outputFor(requestId) {
    return this.messages
      .filter((message) => message.type === 'exec.output' && message.requestId === requestId)
      .map((message) => message.data)
      .join('');
  }

  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

export class McpClient {
  constructor({ port, dataDir }) {
    this.port = port;
    this.dataDir = dataDir;
    this.nextId = 0;
    this.pending = new Map();
    this.lines = [];
    this.stderr = [];
    this.child = spawn(
      process.execPath,
      [path.join(ROOT, 'src', 'mcp', 'mcp-server.js')],
      {
        cwd: ROOT,
        windowsHide: true,
        env: {
          ...process.env,
          ARBITER_HOME: dataDir,
          ARBITER_PORT: String(port),
          ARBITER_MCP_AUTOSTART: '0',
          ARBITER_MCP_APPROVAL_WAIT_MS: '20000',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let buffer = '';
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) this.#onLine(line);
        newline = buffer.indexOf('\n');
      }
    });
    this.child.stderr.on('data', (chunk) => this.stderr.push(chunk.toString('utf8')));
    this.child.on('exit', (code) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP server exited (${code})\n${this.stderr.join('')}`));
      }
      this.pending.clear();
    });
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`${message.error.message} (${message.error.code})`));
      else entry.resolve(message.result);
    }
  }

  request(method, params, { timeoutMs = 30_000 } = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP ${method}\n${this.stderr.join('')}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'arbiter-test', version: '0.1.0' },
    });
    this.notify('notifications/initialized');
    return result;
  }

  async close() {
    try { this.child.stdin.end(); } catch { /* ignore */ }
    await delay(150);
    if (this.child.exitCode === null) {
      try { this.child.kill(); } catch { /* ignore */ }
    }
    await delay(100);
  }
}
