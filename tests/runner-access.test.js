import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Config } from '../src/config.js';
import { createRunner } from '../src/runner/protocol.js';

const IS_WIN = process.platform === 'win32';
const SKIP_REASON =
  'runner access-boundary tests issue Windows PowerShell commands (Get-ChildItem, New-Item, Remove-Item); skipped on POSIX';

function tempDir(prefix = 'arbiter-runner-access-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeConfig({ blockCritical } = {}) {
  const dir = tempDir();
  const config = new Config({ dataDir: dir });
  config.load();
  if (blockCritical !== undefined) {
    // Update the copy on disk rather than mutating shared/global config state.
    config.update({ blockCritical });
  }
  return { config, dir };
}

async function makeRunner(options) {
  const { config, dir } = makeConfig(options);
  const runner = createRunner({ config, logger: null, platform: null });
  return {
    config,
    dir,
    runner,
    handle(op, fields = {}) {
      return runner.handle({ op, ...fields }, { client: { authenticated: true } });
    },
    async close() {
      await runner.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

if (!IS_WIN) {
  test('runner access boundary (skipped on POSIX)', { skip: SKIP_REASON }, () => {});
} else {
  test('runner access: read mode runs a read-only command', { timeout: 60_000 }, async (t) => {
    const env = await makeRunner();
    t.after(() => env.close());

    const reply = await env.handle('exec', {
      mode: 'sync',
      access: 'read',
      command: 'Get-ChildItem',
      timeout_ms: 15_000,
    });

    assert.equal(reply.op, 'exec.result');
    const result = reply.result;
    assert.ok(result, 'expected an exec result');
    assert.notEqual(result.status, 'denied');
    assert.notEqual(result.reason, 'denied');
    assert.equal(result.reason, 'exited');
    assert.equal(result.exit_code, 0);
  });

  test('runner access: read mode denies a write and never touches disk', { timeout: 60_000 }, async (t) => {
    const root = tempDir('arbiter-runner-access-write-');
    const target = path.join(root, 'x.txt');
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const env = await makeRunner();
    t.after(() => env.close());

    const before = env.runner.sessions.list().length;
    const reply = await env.handle('exec', {
      mode: 'sync',
      access: 'read',
      command: `New-Item -ItemType File -Path "${target}" -Force`,
      timeout_ms: 15_000,
    });

    assert.equal(reply.op, 'exec.result');
    const result = reply.result;
    assert.ok(result, 'expected an exec result');
    assert.equal(result.reason, 'denied');
    assert.equal(result.status, 'denied');
    assert.equal(fs.existsSync(target), false, 'a denied write must not create x.txt');
    assert.equal(env.runner.sessions.list().length, before, 'a denied request must not spawn a session');
  });

  test('runner access: full mode runs the same write when blockCritical is off', { timeout: 60_000 }, async (t) => {
    const root = tempDir('arbiter-runner-access-full-');
    const target = path.join(root, 'x.txt');
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const env = await makeRunner({ blockCritical: false });
    t.after(() => env.close());

    const reply = await env.handle('exec', {
      mode: 'sync',
      access: 'full',
      command: `New-Item -ItemType File -Path "${target}" -Force`,
      timeout_ms: 15_000,
    });

    assert.equal(reply.op, 'exec.result');
    const result = reply.result;
    assert.ok(result, 'expected an exec result');
    assert.notEqual(result.status, 'denied');
    assert.equal(result.reason, 'exited');
    assert.equal(result.exit_code, 0);
    assert.equal(fs.existsSync(target), true, 'full access with blockCritical off must create x.txt');
  });

  test('runner access: blockCritical denies a critical full-access command', { timeout: 60_000 }, async (t) => {
    const env = await makeRunner({ blockCritical: true });
    assert.equal(env.config.blockCritical, true);
    t.after(() => env.close());

    // An arbitrary recursive delete (for example Remove-Item -Recurse -Force on
    // a temp directory) is intentionally "high" risk, not "critical": full
    // access auto-approves high-risk commands. "Critical" is reserved for
    // system/disk destruction, which blockCritical always rejects. Drive Z does
    // not exist, so even a policy regression cannot damage anything here.
    const registry = env.runner.sessions;
    const originalCreate = registry.create.bind(registry);
    let sessionsCreated = 0;
    registry.create = (...args) => {
      sessionsCreated += 1;
      return originalCreate(...args);
    };
    const before = registry.list().length;

    const reply = await env.handle('exec', {
      mode: 'sync',
      access: 'full',
      command: 'Format-Volume -DriveLetter Z -Confirm:$false',
      timeout_ms: 15_000,
    });

    assert.equal(reply.op, 'exec.result');
    const result = reply.result;
    assert.ok(result, 'expected an exec result');
    assert.ok(
      result.status === 'denied' || result.reason === 'denied',
      `blockCritical must deny this command; got status=${result.status} reason=${result.reason} exit_code=${result.exit_code}`,
    );
    // Transient exec sessions are killed before the reply returns, so list()
    // alone can miss them; count create() calls as well.
    assert.equal(sessionsCreated, 0, 'a denied critical command must not create a session');
    assert.equal(registry.list().length, before, 'a denied critical command must not grow the session list');
  });

  test('runner access: a denied request does not grow the session list', { timeout: 60_000 }, async (t) => {
    const root = tempDir('arbiter-runner-access-session-');
    const target = path.join(root, 'x.txt');
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const env = await makeRunner();
    t.after(() => env.close());

    const before = env.runner.sessions.list().length;
    const reply = await env.handle('exec', {
      mode: 'sync',
      access: 'read',
      command: `New-Item -ItemType File -Path "${target}" -Force`,
      timeout_ms: 15_000,
    });

    assert.equal(reply.op, 'exec.result');
    assert.ok(reply.result, 'expected an exec result');
    assert.equal(reply.result.reason, 'denied');
    assert.equal(env.runner.sessions.list().length, before, 'denied execs must be rejected before session creation');
  });
}
