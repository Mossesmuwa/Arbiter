import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WindowsAdapter } from '../src/platform/windows.js';
import { LinuxAdapter } from '../src/platform/linux.js';
import { ExecutionEngine } from '../src/engine/engine.js';

function linuxAdapter(tools) {
  const adapter = new LinuxAdapter({ config: {}, logger: null, rootDir: process.cwd() });
  Object.assign(adapter.tools, { bash: null, pwsh: null, node: null, python: null }, tools);
  return adapter;
}

function windowsAdapter(tools) {
  const adapter = new WindowsAdapter({ config: {}, logger: null, rootDir: process.cwd() });
  Object.assign(adapter.tools, { powershell: null, pwsh: null, cmd: null, node: null, python: null }, tools);
  return adapter;
}

test('linux adapter: defaults to bash, then pwsh, node, python', () => {
  assert.equal(linuxAdapter({ bash: '/bin/bash', node: '/usr/bin/node' }).defaultRuntime, 'bash');
  assert.equal(linuxAdapter({ pwsh: '/usr/bin/pwsh', node: '/usr/bin/node' }).defaultRuntime, 'pwsh');
  assert.equal(linuxAdapter({ node: '/usr/bin/node', python: '/usr/bin/python3' }).defaultRuntime, 'node');
  assert.equal(linuxAdapter({ python: '/usr/bin/python3' }).defaultRuntime, 'python');
  assert.equal(linuxAdapter({}).defaultRuntime, null);
});

test('windows adapter: defaults to powershell, then pwsh, cmd, node, python', () => {
  assert.equal(windowsAdapter({ powershell: 'powershell.exe', cmd: 'cmd.exe' }).defaultRuntime, 'powershell');
  assert.equal(windowsAdapter({ pwsh: 'pwsh.exe', cmd: 'cmd.exe' }).defaultRuntime, 'pwsh');
  assert.equal(windowsAdapter({ cmd: 'cmd.exe', node: 'node.exe' }).defaultRuntime, 'cmd');
  assert.equal(windowsAdapter({ python: 'python.exe' }).defaultRuntime, 'python');
  assert.equal(windowsAdapter({}).defaultRuntime, null);
});

function makeEngine(root, platform) {
  const spawns = [];
  const engine = new ExecutionEngine({
    config: {
      allowedRoots: [root],
      projects: [],
      autoApproveReadOnly: false,
      blockCritical: true,
      notifications: false,
      defaultTimeoutMs: 5_000,
      maxTimeoutMs: 10_000,
      approvalTimeoutMs: 1_000,
      maxConcurrent: 4,
      maxOutputBytes: 200_000,
      maxSessions: 2,
      maxSessionMs: 60_000,
      sessionIdleTimeoutMs: 0,
      network: { allowHosts: [], maxBytes: 524_288, timeoutMs: 20_000, followRedirects: 3 },
    },
    platform: {
      buildSpawn(runtime, command, options) {
        spawns.push({ runtime, command, options });
        return { file: process.execPath, args: ['-e', 'process.stdout.write("ok")'] };
      },
      spawnOptions: (cwd) => ({ cwd, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }),
      killTree() {},
      notify: async () => {},
      ...platform,
    },
    logger: null,
    audit: { append() {}, tail: () => [] },
  });
  return { engine, spawns };
}

test('engine: a request without a runtime uses the platform default (bash on Linux)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-default-runtime-'));
  try {
    const { engine, spawns } = makeEngine(root, { capabilities: ['bash', 'node', 'http'], defaultRuntime: 'bash' });
    const result = await engine.submitExec({ requestId: 'req_default_bash', command: 'ls -la', access: 'read' });
    assert.equal(result.ack.type, 'exec.queued');
    assert.equal((await result.completion).status, 'exited');
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].runtime, 'bash');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine: with no runtime available the request is denied with a clear reason', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-default-runtime-'));
  try {
    const { engine, spawns } = makeEngine(root, { capabilities: ['http'], defaultRuntime: null });
    // The engine falls back to powershell, which this machine does not have.
    const denied = await engine.submitExec({ requestId: 'req_none', command: 'ls', access: 'read' });
    assert.equal(denied.ack.type, 'exec.denied');
    assert.equal(spawns.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine: read access rejects command substitution that hides a command', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-default-runtime-'));
  try {
    const { engine, spawns } = makeEngine(root, { capabilities: ['bash', 'http'], defaultRuntime: 'bash' });
    for (const [i, command] of ['echo $(sh evil.sh)', 'ls `./evil`', 'cat <(./evil)'].entries()) {
      const denied = await engine.submitExec({ requestId: `req_sub_${i}`, runtime: 'bash', command, access: 'read' });
      assert.equal(denied.ack.type, 'exec.denied', command);
      assert.equal(denied.ack.reason, 'read-only', command);
    }
    assert.equal(spawns.length, 0, 'nothing was spawned');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine: critical POSIX commands are blocked even in full access', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-default-runtime-'));
  try {
    const { engine, spawns } = makeEngine(root, { capabilities: ['bash', 'http'], defaultRuntime: 'bash' });
    for (const [i, command] of ['rm -rf /*', 'mkfs.ext4 /dev/sda1', 'dd if=/dev/zero of=/dev/sda'].entries()) {
      const denied = await engine.submitExec({ requestId: `req_crit_${i}`, runtime: 'bash', command, access: 'full' });
      assert.equal(denied.ack.type, 'exec.denied', command);
      assert.equal(denied.ack.reason, 'blocked-critical', command);
    }
    assert.equal(spawns.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
