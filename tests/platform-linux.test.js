import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LinuxAdapter, defaultDataDir } from '../src/platform/linux.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const linuxOnly = process.platform !== 'linux';

function makeBaseDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-linux-test-'));
}

async function makeAdapter(t) {
  const base = makeBaseDir();
  const tmpDir = path.join(base, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const adapter = new LinuxAdapter({
    config: { dir: path.join(base, 'data'), tmpDir },
    logger: null,
    rootDir: ROOT,
  });
  t.after(() => {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  await adapter.init();
  return { adapter, base };
}

function spawnAndWait(adapter, runtime, command, cwd) {
  const descriptor = adapter.buildSpawn(runtime, command, { cwd });
  return new Promise((resolve, reject) => {
    const child = spawn(descriptor.file, descriptor.args, adapter.spawnOptions(cwd));
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`Command did not finish in time\n${stdout}\n${stderr}`));
    }, 20_000);
    timer.unref?.();
    child.once('error', (error) => {
      clearTimeout(timer);
      descriptor.cleanup?.();
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      descriptor.cleanup?.();
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test('linux adapter: init detects bash and node runtimes', { skip: linuxOnly }, async (t) => {
  const { adapter } = await makeAdapter(t);
  assert.equal(adapter.id, 'linux');
  assert.equal(adapter.name, 'Linux');
  assert.ok(adapter.tools.bash, 'bash was not detected');
  assert.ok(adapter.tools.node, 'node was not detected');
  const capabilities = adapter.capabilities;
  assert.ok(capabilities.includes('bash'));
  assert.ok(capabilities.includes('node'));
  assert.ok(capabilities.includes('files'));
  assert.ok(capabilities.includes('mcp'));
});

test('linux adapter: bash spawn captures stdout and exit code', { skip: linuxOnly }, async (t) => {
  const { adapter, base } = await makeAdapter(t);
  const marker = `arbiter-bash-${Date.now().toString(36)}`;
  const result = await spawnAndWait(adapter, 'bash', `printf '%s\\n' '${marker}'`, base);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(marker), 'stdout was not captured');
});

test('linux adapter: non-zero exit codes and stderr are preserved', { skip: linuxOnly }, async (t) => {
  const { adapter, base } = await makeAdapter(t);
  const result = await spawnAndWait(adapter, 'bash', 'echo failure >&2; exit 7', base);
  assert.equal(result.code, 7);
  assert.ok(result.stderr.includes('failure'));
});

test('linux adapter: node runtime executes real code', { skip: linuxOnly }, async (t) => {
  const { adapter, base } = await makeAdapter(t);
  const result = await spawnAndWait(adapter, 'node', 'console.log(process.platform)', base);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes('linux'));
});

test('linux adapter: spawn rejects a missing or non-directory cwd', { skip: linuxOnly }, async (t) => {
  const { adapter, base } = await makeAdapter(t);
  assert.throws(() => adapter.spawnOptions(path.join(base, 'does-not-exist')), /does not exist/);
  const file = path.join(base, 'file.txt');
  fs.writeFileSync(file, 'x');
  assert.throws(() => adapter.spawnOptions(file), /not a folder/);
  assert.throws(() => adapter.buildSpawn('cmd', 'dir', { cwd: base }), /not available on Linux/);
});

test('linux adapter: timeout kills the whole process group', { skip: linuxOnly }, async (t) => {
  const { adapter, base } = await makeAdapter(t);
  // SIGTERM is ignored on purpose: the adapter must escalate to SIGKILL.
  const descriptor = adapter.buildSpawn('bash', "trap '' TERM; sleep 30 & sleep 30; wait", { cwd: base });
  const child = spawn(descriptor.file, descriptor.args, adapter.spawnOptions(base));
  const started = Date.now();
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const closed = new Promise((resolve) => child.once('close', resolve));
  // Same path the engine uses when a run exceeds its timeout.
  const timer = setTimeout(() => adapter.killTree(child.pid, child), 100);
  const outcome = await Promise.race([
    closed.then(() => 'closed'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 8_000)),
  ]);
  clearTimeout(timer);
  descriptor.cleanup?.();
  assert.equal(outcome, 'closed', 'timeout kill did not stop the process group');
  assert.ok(Date.now() - started < 8_000, 'timeout kill took too long');
});

test('linux adapter: system info comes from os and /etc/os-release', { skip: linuxOnly }, async (t) => {
  const { adapter } = await makeAdapter(t);
  const info = await adapter.getSystemInfo();
  assert.equal(info.platform, 'linux');
  assert.equal(typeof info.release, 'string');
  assert.ok(info.uptime > 0);
  assert.ok(info.cpus > 0);
  assert.ok(info.distribution === null || typeof info.distribution === 'string');
  if (typeof info.distribution === 'string') assert.ok(info.distribution.length > 0);
  assert.ok(info.capabilities.includes('bash'));
});

test('linux adapter: processes are read from /proc with a stable shape', { skip: linuxOnly }, async (t) => {
  const { adapter } = await makeAdapter(t);
  const result = await adapter.processes({ limit: 20 });
  assert.ok(Array.isArray(result.processes));
  assert.ok(result.processes.length > 0, 'expected at least one process');
  assert.ok(result.total >= result.processes.length);
  for (const entry of result.processes) {
    assert.equal(typeof entry.pid, 'number');
    assert.ok(entry.pid > 0);
    assert.equal(typeof entry.name, 'string');
    assert.ok(entry.name.length > 0);
    assert.equal(typeof entry.memory, 'number');
    assert.ok(entry.memory >= 0);
  }
  const filtered = await adapter.processes({ filter: 'definitely-not-a-process-name', limit: 20 });
  assert.equal(filtered.processes.length, 0);
});

test('linux adapter: ports parse /proc/net/tcp and include our listener', { skip: linuxOnly }, async (t) => {
  const { adapter } = await makeAdapter(t);
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const expectedPort = server.address().port;
  try {
    const result = await adapter.ports();
    assert.ok(Array.isArray(result.ports));
    const match = result.ports.find((entry) => entry.port === expectedPort);
    assert.ok(match, `listening port ${expectedPort} was not reported`);
    for (const entry of result.ports) {
      assert.equal(typeof entry.address, 'string');
      assert.equal(typeof entry.port, 'number');
      assert.ok(entry.pid === 'unknown' || typeof entry.pid === 'number');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('linux adapter: clipboard, screenshot, and open fail gracefully without tools', { skip: linuxOnly }, async (t) => {
  const { adapter, base } = await makeAdapter(t);
  adapter.tools.clipboard = null;
  adapter.tools.screenshot = null;
  adapter.tools.open = null;

  const read = await adapter.clipboardRead();
  assert.equal(read.ok, false);
  assert.equal(read.supported, false);

  const write = await adapter.clipboardWrite('arbiter');
  assert.equal(write.ok, false);
  assert.equal(write.supported, false);

  const shot = await adapter.captureScreenshot({ target: path.join(base, 'shot.png') });
  assert.equal(shot.ok, false);
  assert.equal(shot.supported, false);
  assert.equal(fs.existsSync(path.join(base, 'shot.png')), false);

  const opened = await adapter.openPath(base);
  assert.equal(opened.ok, false);
  assert.equal(opened.supported, false);
});

test('linux adapter: startup reports an honest structured state', { skip: linuxOnly }, async (t) => {
  const { adapter } = await makeAdapter(t);
  const state = await adapter.getStartup();
  assert.equal(typeof state.enabled, 'boolean');
  assert.equal(typeof state.supported, 'boolean');
  if (!state.supported) assert.ok(state.message);
  assert.ok(defaultDataDir().endsWith(path.posix.join('.arbiter')) || process.env.ARBITER_HOME);
});
