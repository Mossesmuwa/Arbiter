import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { StreamCapture } from '../src/runner/streams.js';
import { SessionRegistry, quoteForShell } from '../src/runner/session.js';
import { ExecManager } from '../src/runner/exec.js';

const IS_WIN = process.platform === 'win32';

function tempDir(prefix = 'arbiter-exec-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeConfig(root, runner = {}) {
  return {
    runner: {
      maxOutputBytes: 1_048_576,
      defaultTimeoutMs: 10_000,
      maxTimeoutMs: 20_000,
      signalGraceMs: 500,
      maxSessions: 4,
      ...runner,
    },
    runnerSessionDir: path.join(root, 'sessions'),
    runnerSpillDir: path.join(root, 'spill'),
    maxOutputBytes: 1_048_576,
  };
}

function hasCommand(name) {
  try {
    return spawnSync(IS_WIN ? 'where.exe' : 'which', [name], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

const SHELLS = IS_WIN
  ? [hasCommand('powershell.exe') && 'powershell', hasCommand('cmd.exe') && 'cmd'].filter(Boolean)
  : hasCommand('bash') ? ['bash'] : [];

function commandFor(shell, text) {
  // `echo` is valid in both cmd and bash; only PowerShell needs Write-Output.
  return shell === 'powershell' ? `Write-Output ${text}` : `echo ${text}`;
}

function pwdCommand(shell) {
  if (shell === 'cmd') return 'cd';
  if (shell === 'bash') return 'pwd';
  return 'Get-Location';
}

function cdCommand(shell, target) {
  if (shell === 'cmd') return `cd /d "${target}"`;
  if (shell === 'bash') return `cd "${target}"`;
  return `Set-Location -LiteralPath '${target.replace(/'/g, "''")}'`;
}

async function run(session, command, extra = {}) {
  const frames = [];
  const result = await session.exec({
    command,
    timeoutMs: 10_000,
    onFrame: (frame) => frames.push(frame),
    ...extra,
  });
  return { result, frames, text: frames.map((frame) => frame.data).join('') };
}

test('StreamCapture decodes UTF-8 across chunk boundaries', async () => {
  const frames = [];
  const capture = new StreamCapture({ maxOutputBytes: 1024, onFrame: (frame) => frames.push(frame) });
  const text = 'héllo € ☃';
  const buffer = Buffer.from(text, 'utf8');
  const cut = buffer.indexOf(0xe2) + 1; // inside the euro sign
  capture.push('stdout', buffer.subarray(0, cut));
  capture.push('stdout', buffer.subarray(cut));
  const merged = frames.map((frame) => frame.data).join('');
  assert.equal(merged, text);
  assert.ok(!merged.includes('\uFFFD'));
  assert.deepEqual(frames.map((frame) => frame.seq), [1, 2]);
  assert.equal(frames[1].offset, Buffer.byteLength(frames[0].data, 'utf8'));
  const summary = await capture.end();
  assert.equal(summary.bytes_stdout, buffer.length);
  assert.equal(summary.seq, frames.length);
});

test('StreamCapture paginates reads without splitting characters', async () => {
  const capture = new StreamCapture({ maxOutputBytes: 64 });
  for (const part of ['ab', 'cd', 'ef']) capture.push('stdout', part);
  let page = capture.read({ offset: 0, limit: 2 });
  assert.equal(page.data, 'ab');
  assert.equal(page.next_offset, 2);
  assert.equal(page.encoding, 'utf8');
  assert.equal(page.binary, false);
  assert.equal(page.eof, false);
  page = capture.read({ offset: 2, limit: 100 });
  assert.equal(page.data, 'cdef');
  assert.equal(page.eof, false);
  const summary = await capture.end();
  assert.equal(summary.bytes_total, 6);
  page = capture.read({ offset: 4, limit: 100 });
  assert.equal(page.data, 'ef');
  assert.equal(page.eof, true);

  const multibyte = new StreamCapture({ maxOutputBytes: 16, windowBytes: 8 });
  const pushed = multibyte.push('stdout', 'é');
  assert.equal(pushed.bytes, 2);
  assert.equal(multibyte.read({ offset: 0, limit: 1 }).data, '');
  assert.equal(multibyte.read({ offset: 0, limit: 2 }).data, 'é');
});

test('StreamCapture truncates into a spill sink and keeps a 4 KB head', async () => {
  const spilled = [];
  const summarySeen = [];
  const spill = {
    path: 'spill://out.txt',
    write(text) {
      spilled.push(text);
    },
    end() {
      summarySeen.push('ended');
    },
  };
  const capture = new StreamCapture({ maxOutputBytes: 10, spill });
  capture.push('stdout', 'abcdefghijklmno');
  const summary = await capture.end();
  assert.equal(summary.truncated, true);
  assert.equal(summary.spill_path, 'spill://out.txt');
  assert.equal(summary.bytes_total, 15);
  assert.equal(summary.head, 'abcdefghij');
  assert.equal(spilled.join(''), 'klmno');
  assert.deepEqual(summarySeen, ['ended']);
  const page = capture.read({ offset: 0, limit: 100 });
  assert.equal(page.data, 'abcdefghij');
  assert.equal(page.eof, true);

  const dropped = new StreamCapture({ maxOutputBytes: 4 });
  dropped.push('stdout', 'abcdefgh');
  const droppedSummary = dropped.summary();
  assert.equal(droppedSummary.truncated, true);
  assert.equal(droppedSummary.spill_path, null);
  assert.equal(droppedSummary.head, 'abcd');
  assert.equal(dropped.read({ offset: 0, limit: 99 }).data, 'abcd');
});

test('StreamCapture flow control window and ack', () => {
  const frames = [];
  const capture = new StreamCapture({ windowBytes: 8, onFrame: (frame) => frames.push(frame) });
  assert.equal(capture.window(), 8);
  capture.push('stdout', 'hi');
  assert.equal(capture.window(), 6);
  assert.equal(frames[0].credit, 6);
  assert.equal(capture.ack(2), 8);
  assert.equal(capture.ack(999), 8);
});

test('quoteForShell quotes each family', () => {
  assert.equal(quoteForShell('powershell', "it's"), "'it''s'");
  assert.equal(quoteForShell('bash', "a'b"), "'a'\\''b'");
  assert.equal(quoteForShell('cmd', 'a b'), '"a b"');
});

for (const shell of SHELLS) {
  test(`session lifecycle (${shell})`, { timeout: 90_000 }, async () => {
    const root = tempDir();
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const config = makeConfig(root);
    const registry = new SessionRegistry({ config });
    const id = `sess-${shell}`;
    try {
      const info = await registry.create({ session_id: id, shell, cwd: root });
      assert.equal(info.session_id, id);
      assert.equal(info.shell, shell);
      assert.equal(info.state, 'ready');
      assert.ok(info.pid > 0);
      assert.equal(fs.existsSync(path.join(config.runnerSessionDir, id)), true);
      const session = registry.get(id);
      assert.ok(session);

      const hi = await run(session, commandFor(shell, 'hi'));
      assert.equal(hi.result.exit_code, 0);
      assert.equal(hi.result.reason, 'exited');
      assert.match(hi.text, /hi/);

      await run(session, cdCommand(shell, sub));
      const pwd = await run(session, pwdCommand(shell));
      assert.match(pwd.text.toLowerCase(), /sub/);

      // Passing cwd explicitly advances the stored state (used by snapshots).
      await run(session, pwdCommand(shell), { cwd: sub });
      const snap = await registry.snapshot(id);
      assert.equal(snap.shell, shell);
      assert.equal(snap.cwd, path.resolve(sub));
      assert.equal(typeof snap.env, 'object');

      await registry.reset(id);
      assert.equal(session.cwd, path.resolve(root));
      const afterReset = await run(session, pwdCommand(shell));
      assert.ok(afterReset.text.includes(path.basename(root)));

      await run(session, cdCommand(shell, sub));
      await registry.restore(id, snap);
      const restored = await run(session, pwdCommand(shell));
      assert.ok(restored.text.includes(path.basename(sub)));

      const exited = await run(session, 'exit 3');
      assert.equal(exited.result.exit_code, 3);
      assert.equal(registry.get(id), null);
      const kill = await registry.kill(id, { graceMs: 200 });
      assert.equal(kill.session, null);
      assert.equal(kill.exit, null);
    } finally {
      await registry.shutdown();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test(`session limits, PTY honesty and idempotent kill (${shell})`, { timeout: 60_000 }, async () => {
    const root = tempDir();
    const config = makeConfig(root, { maxSessions: 1 });
    const registry = new SessionRegistry({ config });
    const id = `limit-${shell}`;
    try {
      const ptyAvailable = await registry.detectPty();
      if (!ptyAvailable) {
        await assert.rejects(
          registry.create({ session_id: `${id}-pty`, shell, cwd: root, pty: true }),
          (error) => error.code === 'EUNSUPPORTED',
        );
      }
      await registry.create({ session_id: id, shell, cwd: root });
      await assert.rejects(
        registry.create({ session_id: `${id}-two`, shell, cwd: root }),
        (error) => error.code === 'ERANGE',
      );
      const first = await registry.kill(id, { graceMs: 200 });
      const second = await registry.kill(id, { graceMs: 200 });
      assert.equal(second.session, null);
      assert.equal(second.exit, null);
      assert.ok(first);
      assert.equal(fs.existsSync(path.join(config.runnerSessionDir, id)), false);
      assert.equal(registry.has(id), false);
    } finally {
      await registry.shutdown();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test(`exec pipeline (${shell})`, { timeout: 120_000 }, async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const sessions = new SessionRegistry({ config });
    const hooks = { policy: null };
    const manager = new ExecManager({ config, sessions, hooks });
    const sessionId = `exec-${shell}`;
    try {
      await sessions.create({ session_id: sessionId, shell, cwd: root });
      const hi = commandFor(shell, 'hi');

      const sync = await manager.submit({ session_id: sessionId, mode: 'sync', command: hi });
      assert.equal(sync.result.exit_code, 0);
      assert.equal(sync.result.reason, 'exited');
      assert.equal(sync.result.provenance, 'untrusted');
      assert.equal(sync.result.session_id, sessionId);
      assert.match(sync.result.stdout, /hi/);

      const seen = [];
      const onFrame = (frame) => seen.push(frame);
      manager.on('frame', onFrame);
      const asyncReply = await manager.submit({ session_id: sessionId, mode: 'async', command: hi });
      const record = await manager.wait(asyncReply.exec_id, 15_000);
      manager.off('frame', onFrame);
      const streamFrames = seen.filter((f) => f.op === 'stream' && f.exec_id === asyncReply.exec_id);
      const exitFrame = seen.find((f) => f.op === 'exec.exit' && f.exec_id === asyncReply.exec_id);
      assert.ok(streamFrames.length >= 1);
      assert.match(streamFrames.map((f) => f.data).join(''), /hi/);
      assert.ok(exitFrame);
      assert.equal(exitFrame.reason, 'exited');
      assert.equal(exitFrame.exit_code, 0);
      assert.equal(record.exit_code, 0);
      assert.deepEqual(manager.list().map((item) => item.exec_id).includes(asyncReply.exec_id), true);

      const page = await manager.output(asyncReply.exec_id, { offset: 0, limit: 1 });
      assert.equal(page.encoding, 'utf8');
      assert.equal(typeof page.data, 'string');
      assert.ok(page.next_offset >= 0);

      await assert.rejects(manager.submit({ argv: ['a', 5] }), (error) => error.code === 'EINVAL');
      await assert.rejects(manager.submit({ argv: [] }), (error) => error.code === 'EINVAL');
      await assert.rejects(manager.submit({ argv: ['a'], command: 'b' }), (error) => error.code === 'EINVAL');
      await assert.rejects(manager.submit({ command: 'x'.repeat(8_001) }), (error) => error.code === 'ETOOBIG');
      await assert.rejects(
        manager.submit({ command: hi, stdin: 'x'.repeat(65_537) }),
        (error) => error.code === 'ETOOBIG',
      );
      await assert.rejects(
        manager.submit({ session_id: 'missing', mode: 'sync', command: hi }),
        (error) => error.code === 'ENOTFOUND',
      );

      manager.hooks.policy = {
        classify: () => ({ level: 'low' }),
        decide: () => ({ allow: false }),
      };
      const denied = await manager.submit({ shell, command: hi, dry_run: true });
      assert.equal(denied.reason, 'denied');
      manager.hooks.policy = {
        classify: () => ({ level: 'low' }),
        decide: () => ({ allow: true }),
      };
      const dry = await manager.submit({ shell, command: hi, dry_run: true });
      assert.equal(dry.dry_run, true);
      assert.equal(dry.shell, shell);
      assert.ok(dry.command);
      assert.equal(sessions.list().length, 1);
      manager.hooks.policy = null;

      const transient = await manager.submit({ mode: 'sync', command: hi });
      assert.equal(transient.result.exit_code, 0);
      assert.match(transient.result.stdout, /hi/);
      assert.equal(sessions.list().length, 1);

      const scriptBody = commandFor(shell, 'scripted');
      const scripted = await manager.submit({ session_id: sessionId, mode: 'script', script: scriptBody });
      const scriptedRecord = await manager.wait(scripted.exec_id, 15_000);
      assert.match(scriptedRecord.stdout, /scripted/);

      const first = await manager.submit({ mode: 'sync', command: hi, idempotency_key: 'key-1' });
      const second = await manager.submit({ mode: 'sync', command: hi, idempotency_key: 'key-1' });
      assert.equal(first.exec_id, second.exec_id);
      assert.ok(second.result);

      const sleep = shell === 'cmd' ? 'ping -n 6 127.0.0.1 >nul' : shell === 'bash' ? 'sleep 5' : 'Start-Sleep 5';
      const timeoutId = `timeout-${shell}`;
      await sessions.create({ session_id: timeoutId, shell, cwd: root });
      const started = Date.now();
      const timed = await manager.submit({ session_id: timeoutId, mode: 'sync', command: sleep, timeout_ms: 300 });
      assert.equal(timed.result.reason, 'timeout');
      assert.ok(timed.result.duration_ms < 5_000);
      assert.ok(Date.now() - started < 5_000);
    } finally {
      await manager.shutdown();
      await sessions.shutdown();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}
