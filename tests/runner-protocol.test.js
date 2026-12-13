import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import { Config } from '../src/config.js';
import { ulid } from '../src/runner/ids.js';
import { createRunnerServer } from '../src/runner/server.js';

const POSIX = process.platform !== 'win32';
const MARKER = 'arbiter-protocol-ok';
const PRINT = POSIX ? `printf '${MARKER}\\n'` : `Write-Output '${MARKER}'`;
const SLEEP_PRINT = POSIX ? `sleep 0.2; printf '${MARKER}\\n'` : `Start-Sleep -Milliseconds 200; Write-Output '${MARKER}'`;

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-runner-proto-'));
  const config = new Config({ dataDir: dir });
  config.load();
  return config;
}

async function startRunner() {
  const config = tempConfig();
  const runner = createRunnerServer({ config, logger: null, platform: null });
  const server = http.createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (!runner.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    config,
    runner,
    port,
    async close() {
      await runner.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/runner`);
  const waiters = new Map();
  const frames = [];
  const closes = [];
  ws.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    frames.push(message);
    if (message.request_id && waiters.has(message.request_id) && message.op !== 'stream' && message.op !== 'exec.exit') {
      const waiter = waiters.get(message.request_id);
      waiters.delete(message.request_id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  ws.on('close', (code) => {
    for (const waiter of waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ op: 'closed', code });
    }
    waiters.clear();
    closes.push(code);
  });
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    frames,
    closes,
    opened,
    request(op, fields = {}, timeoutMs = 30_000) {
      const requestId = ulid();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(requestId);
          reject(new Error(`${op} timed out`));
        }, timeoutMs);
        waiters.set(requestId, { resolve, reject, timer });
        ws.send(JSON.stringify({ op, request_id: requestId, ...fields }));
      });
    },
    waitExit(execId, timeoutMs = 30_000) {
      return new Promise((resolve) => {
        const existing = frames.find((frame) => frame.op === 'exec.exit' && frame.exec_id === execId);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => resolve(null), timeoutMs);
        const interval = setInterval(() => {
          const found = frames.find((frame) => frame.op === 'exec.exit' && frame.exec_id === execId);
          if (found) {
            clearInterval(interval);
            clearTimeout(timer);
            resolve(found);
          }
        }, 25);
        interval.unref?.();
      });
    },
    close() {
      try { ws.close(); } catch { /* ignore */ }
    },
  };
}

test('runner: handshake authenticates and advertises capabilities', { timeout: 60_000 }, async (t) => {
  const server = await startRunner();
  t.after(() => server.close());

  const bad = client(server.port);
  await bad.opened;
  const denied = await bad.request('hello', { proto: '1.0', token: 'wrong-token' });
  assert.equal(denied.op, 'error');
  assert.equal(denied.error.code, 'EAUTH');
  bad.close();

  const good = client(server.port);
  t.after(() => good.close());
  await good.opened;
  const hello = await good.request('hello', { proto: '1.0', token: server.config.token, client: { name: 'test' } });
  assert.equal(hello.op, 'hello.ok');
  assert.equal(hello.proto, '1.0');
  assert.ok(Array.isArray(hello.runner.shells));
  assert.equal(hello.runner.stdin, true);
  assert.ok(hello.runner.limits.max_output_bytes >= 64_000);
  assert.ok(hello.runner.features.includes('stream'));
  assert.ok(hello.runner.elevation && typeof hello.runner.elevation.current === 'string');

  const heartbeat = await good.request('heartbeat');
  assert.equal(heartbeat.op, 'heartbeat.ok');

  const unknown = await good.request('nope');
  assert.equal(unknown.op, 'error');
  assert.equal(unknown.error.code, 'EINVAL');
});

test('runner: rejects an unknown protocol major', { timeout: 60_000 }, async (t) => {
  const server = await startRunner();
  const c = client(server.port);
  t.after(() => c.close());
  await c.opened;
  const reply = await c.request('hello', { proto: '2.0', token: server.config.token });
  assert.equal(reply.op, 'error');
  assert.equal(reply.error.code, 'EPROTO');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(c.closes.includes(4002));
  await server.close();
});

test('runner: sync exec returns structured result and audit trail', { timeout: 90_000 }, async (t) => {
  const server = await startRunner();
  const c = client(server.port);
  t.after(async () => {
    c.close();
    await server.close();
  });
  await c.opened;
  await c.request('hello', { proto: '1.0', token: server.config.token });

  const reply = await c.request('exec', { mode: 'sync', command: PRINT, timeout_ms: 30_000 }, 60_000);
  assert.equal(reply.op, 'exec.result');
  const result = reply.result;
  assert.equal(result.reason, 'exited');
  assert.equal(result.exit_code, 0);
  assert.match(result.stdout, new RegExp(MARKER));
  assert.ok(result.duration_ms >= 0);
  assert.ok(result.bytes_stdout > 0);
  assert.equal(result.provenance, 'untrusted');

  const audit = await c.request('audit.replay', { since: 0, limit: 50 });
  assert.equal(audit.op, 'audit.replay');
  assert.ok(audit.entries.length >= 1);
  assert.ok(audit.entries.every((entry) => typeof entry.hash === 'string' && entry.hash.length === 64));

  const metrics = await c.request('metrics.get');
  assert.equal(metrics.op, 'metrics.get');
  assert.ok(metrics.metrics.ops.exec.count >= 1);
});

test('runner: async exec streams frames then exit', { timeout: 90_000 }, async (t) => {
  const server = await startRunner();
  const c = client(server.port);
  t.after(async () => {
    c.close();
    await server.close();
  });
  await c.opened;
  await c.request('hello', { proto: '1.0', token: server.config.token });

  const started = await c.request('exec', { command: SLEEP_PRINT, timeout_ms: 30_000 });
  assert.equal(started.op, 'exec.started');
  assert.ok(started.exec_id);
  const exit = await c.waitExit(started.exec_id, 30_000);
  assert.ok(exit, 'expected an exec.exit frame');
  assert.equal(exit.reason, 'exited');
  assert.equal(exit.exit_code, 0);
  const streamed = c.frames
    .filter((frame) => frame.op === 'stream' && frame.exec_id === started.exec_id)
    .map((frame) => frame.data)
    .join('');
  assert.match(streamed, new RegExp(MARKER));
  const exitFrame = c.frames.find((frame) => frame.op === 'exec.exit' && frame.exec_id === started.exec_id);
  assert.ok(exitFrame.bytes_stdout > 0);
});

test('runner: dry-run resolves without spawning', { timeout: 90_000 }, async (t) => {
  const server = await startRunner();
  const c = client(server.port);
  t.after(async () => {
    c.close();
    await server.close();
  });
  await c.opened;
  await c.request('hello', { proto: '1.0', token: server.config.token });

  const reply = await c.request('exec', { mode: 'sync', dry_run: true, command: PRINT }, 30_000);
  assert.equal(reply.op, 'exec.result');
  const result = reply.result;
  assert.equal(result.dry_run, true);
  assert.ok(result.exit_code == null);
  assert.equal(result.stdout || '', '');
  assert.notEqual(result.reason, 'exited');
});

test('runner: session lifecycle, stdin and snapshot', { timeout: 90_000 }, async (t) => {
  const server = await startRunner();
  const c = client(server.port);
  t.after(async () => {
    c.close();
    await server.close();
  });
  await c.opened;
  await c.request('hello', { proto: '1.0', token: server.config.token });

  const created = await c.request('session.create', { shell: POSIX ? 'bash' : 'powershell', cwd: os.tmpdir() });
  assert.equal(created.op, 'session.ok');
  const sessionId = created.session.session_id || created.session.id;
  assert.ok(sessionId);

  const listed = await c.request('session.list');
  assert.ok(listed.sessions.some((session) => (session.session_id || session.id) === sessionId));

  const snapshot = await c.request('session.snapshot', { session_id: sessionId });
  assert.equal(snapshot.op, 'session.snapshot');
  assert.ok(snapshot.snapshot);

  const killed = await c.request('session.kill', { session_id: sessionId, grace_ms: 1000 });
  assert.equal(killed.op, 'session.ok');
  const again = await c.request('session.kill', { session_id: sessionId, grace_ms: 100 });
  assert.equal(again.op, 'error');
  assert.equal(again.error.code, 'ENOTFOUND');
});

test('runner: path read is root-guarded', { timeout: 60_000 }, async (t) => {
  const server = await startRunner();
  const c = client(server.port);
  t.after(async () => {
    c.close();
    await server.close();
  });
  await c.opened;
  await c.request('hello', { proto: '1.0', token: server.config.token });

  const outside = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  const reply = await c.request('read', { path: outside, limit: 100 });
  assert.equal(reply.op, 'error');
  assert.equal(reply.error.code, 'EACCES');
});
