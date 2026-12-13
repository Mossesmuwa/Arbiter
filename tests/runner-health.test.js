import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  diskHealth,
  processHealth,
  runnerHealth,
  reapOrphans,
} from '../src/runner/health.js';

const HOUR_MS = 60 * 60 * 1000;
const HIGH_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;

// A 1 ms process probe keeps the suite fast while still exercising the honest
// "unavailable" branch. The single real OS probe is covered above.
const FAST_UNKNOWN = { runner: { health: { timeoutMs: 1 } } };

async function withTempDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'arbiter-health-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function age(pathname, ageMs) {
  const stamp = new Date(Date.now() - ageMs);
  await fsp.utimes(pathname, stamp, stamp);
}

/* ------------------------------------------------------------------ */
/* diskHealth                                                          */
/* ------------------------------------------------------------------ */

test('diskHealth: reports an existing volume and a missing path without failing', async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, 'does-not-exist');
    const result = await diskHealth({ paths: [dir, missing], minFreeBytes: 0 });

    assert.equal(result.ok, true);
    assert.equal(result.min_free_bytes, 0);
    assert.equal(result.volumes.length, 2);

    const existing = result.volumes.find((volume) => volume.path === dir);
    assert.ok(existing, 'the temp dir must be present');
    assert.equal(existing.error, undefined);
    assert.ok(Number.isFinite(existing.free_bytes));
    assert.ok(existing.free_bytes >= 0);
    assert.ok(Number.isFinite(existing.total_bytes));
    assert.ok(existing.total_bytes >= existing.free_bytes);

    const absent = result.volumes.find((volume) => volume.path === missing);
    assert.deepEqual(absent, { path: missing, error: 'ENOENT' });
  });
});

test('diskHealth: defaults to homedir and tmpdir once each', async () => {
  const result = await diskHealth({ minFreeBytes: 0 });
  const paths = result.volumes.map((volume) => volume.path);
  const expected = new Set(
    [os.homedir(), os.tmpdir()].map((value) => {
      const resolved = path.resolve(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }),
  );

  assert.ok(paths.length >= 1 && paths.length <= 2);
  assert.equal(new Set(paths.map((value) => path.resolve(value).toLowerCase())).size, paths.length);
  for (const value of paths) {
    const resolved = path.resolve(value);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    assert.ok(expected.has(key), `${value} should be homedir or tmpdir`);
  }
});

test('diskHealth: ok flips false when minFreeBytes is unreachable', async () => {
  await withTempDir(async (dir) => {
    const healthy = await diskHealth({ paths: [dir], minFreeBytes: 0 });
    assert.equal(healthy.ok, true);

    const absurd = await diskHealth({ paths: [dir], minFreeBytes: Number.MAX_SAFE_INTEGER });
    assert.equal(absurd.ok, false);
    assert.equal(absurd.min_free_bytes, Number.MAX_SAFE_INTEGER);
    assert.ok(absurd.volumes[0].free_bytes < Number.MAX_SAFE_INTEGER);
  });
});

/* ------------------------------------------------------------------ */
/* processHealth                                                       */
/* ------------------------------------------------------------------ */

test('processHealth: count is numeric or unavailable, and ok flips only above max', async () => {
  // One bounded probe. A short timeout keeps the suite fast on hosts where
  // `tasklist` takes seconds; both honest outcomes are accepted. `maxProcesses:
  // 0` exercises the `count > max` branch when a count is available, and a
  // probe process itself is always counted.
  const result = await processHealth({ maxProcesses: 0, timeoutMs: 250 });

  assert.equal(typeof result.ok, 'boolean');
  assert.equal(result.max, 0);

  if (result.method === 'unavailable') {
    assert.equal(result.count, null);
    assert.equal(result.ok, true, 'unknown is not unhealthy');
    assert.ok(Array.isArray(result.notes));
    assert.ok(result.notes.length > 0);
  } else {
    assert.ok(['tasklist', 'ps'].includes(result.method));
    assert.ok(Number.isInteger(result.count));
    assert.ok(result.count >= 1, 'the probe process itself is counted');
    assert.equal(result.ok, false);
  }
});

/* ------------------------------------------------------------------ */
/* runnerHealth                                                        */
/* ------------------------------------------------------------------ */

test('runnerHealth: shape is complete and reasons match the sub-probes', async () => {
  const result = await runnerHealth({ config: FAST_UNKNOWN, sessions: 2, execs: 3, running: 1 });

  assert.equal(typeof result.ok, 'boolean');
  assert.ok(Array.isArray(result.reasons));
  assert.equal(result.sessions, 2);
  assert.equal(result.execs, 3);
  assert.equal(result.running, 1);
  assert.equal(typeof result.uptime_ms, 'number');
  assert.ok(result.uptime_ms >= 0);
  assert.ok(Number.isFinite(result.memory.rss_bytes) && result.memory.rss_bytes > 0);
  assert.ok(Number.isFinite(result.memory.heap_used_bytes) && result.memory.heap_used_bytes > 0);

  assert.equal(result.reasons.includes('low-disk'), !result.disk.ok);
  assert.equal(result.reasons.includes('too-many-processes'), !result.processes.ok);
  assert.equal(result.reasons.includes('high-memory'), result.memory.rss_bytes > HIGH_MEMORY_BYTES);
  assert.equal(result.ok, result.reasons.length === 0);
});

test('runnerHealth: every failed check contributes its stable reason', async () => {
  await withTempDir(async (dir) => {
    const lowDisk = await runnerHealth({
      config: { runner: { health: { minFreeBytes: Number.MAX_SAFE_INTEGER, timeoutMs: 1 } } },
      extraPaths: [dir],
    });
    assert.equal(lowDisk.disk.ok, false);
    assert.ok(lowDisk.reasons.includes('low-disk'));

    // On a fast platform this really counts processes; on Windows the 1 ms
    // timeout keeps the suite quick and the probe honestly reports unknown.
    const tooBusy = await runnerHealth({
      config: {
        runner: {
          health: { maxProcesses: 0, timeoutMs: process.platform === 'win32' ? 1 : 3000 },
        },
      },
    });
    if (tooBusy.processes.method !== 'unavailable') {
      assert.equal(tooBusy.processes.ok, false);
      assert.ok(tooBusy.reasons.includes('too-many-processes'));
    } else {
      assert.equal(tooBusy.processes.ok, true);
      assert.equal(tooBusy.reasons.includes('too-many-processes'), false);
    }

    const highMemory = await runnerHealth({
      config: { runner: { health: { maxRssBytes: 0, timeoutMs: 1 } } },
    });
    assert.ok(highMemory.memory.rss_bytes > 0);
    assert.ok(highMemory.reasons.includes('high-memory'));
  });
});

test('runnerHealth: never throws on malformed config or paths', async () => {
  const configs = [
    { runner: { health: { minFreeBytes: 'n/a', maxProcesses: 'n/a', maxRssBytes: 'n/a', timeoutMs: 1 } } },
    { runner: { health: { minFreeBytes: -1, maxProcesses: -5, maxRssBytes: -1, timeoutMs: 1 } } },
    { runner: { health: { timeoutMs: -100 } } },
  ];
  for (const config of configs) {
    const result = await runnerHealth({ config, extraPaths: [null, 7, ''] });
    assert.equal(typeof result.ok, 'boolean');
    assert.ok(Array.isArray(result.reasons));
    assert.ok(result.disk && typeof result.disk.ok === 'boolean');
    assert.ok(result.processes && typeof result.processes.ok === 'boolean');
    assert.ok(Number.isFinite(result.memory.rss_bytes));
  }
});

/* ------------------------------------------------------------------ */
/* reapOrphans                                                         */
/* ------------------------------------------------------------------ */

test('reapOrphans: removes old matching dirs, keeps fresh/non-matching entries', async () => {
  await withTempDir(async (base) => {
    const oldUlid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const oldSession = 'sess-abc123';
    const freshUlid = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
    const nonMatching = 'notes';
    const ulidFile = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

    for (const name of [oldUlid, oldSession, freshUlid, nonMatching]) {
      await fsp.mkdir(path.join(base, name));
    }
    await fsp.writeFile(path.join(base, oldUlid, 'marker.txt'), 'session data');
    await fsp.writeFile(path.join(base, ulidFile), 'not a directory');

    await age(path.join(base, oldUlid), 2 * HOUR_MS);
    await age(path.join(base, oldSession), 2 * HOUR_MS);
    await age(path.join(base, ulidFile), 2 * HOUR_MS);

    const result = await reapOrphans({ dir: base, maxAgeMs: HOUR_MS });

    assert.equal(result.scanned, 5);
    assert.deepEqual(result.removed, [oldSession, oldUlid].sort());
    assert.equal(result.kept, 3);
    assert.deepEqual(result.errors, []);

    await assert.rejects(() => fsp.stat(path.join(base, oldUlid)), { code: 'ENOENT' });
    await assert.rejects(() => fsp.stat(path.join(base, oldSession)), { code: 'ENOENT' });
    assert.ok((await fsp.stat(path.join(base, freshUlid))).isDirectory());
    assert.ok((await fsp.stat(path.join(base, nonMatching))).isDirectory());
    assert.equal(await fsp.readFile(path.join(base, ulidFile), 'utf8'), 'not a directory');
  });
});

test('reapOrphans: never follows a symlink or junction, even when it looks old', async (t) => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'arbiter-reap-base-'));
  const target = await fsp.mkdtemp(path.join(os.tmpdir(), 'arbiter-reap-target-'));
  const linkName = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
  const link = path.join(base, linkName);

  try {
    try {
      await fsp.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('this platform/user cannot create symlinks or junctions');
      return;
    }

    const sentinel = path.join(target, 'keep.txt');
    await fsp.writeFile(sentinel, 'do not delete');

    const result = await reapOrphans({ dir: base, maxAgeMs: 0, now: Date.now() + HOUR_MS });

    assert.equal(result.scanned, 1);
    assert.deepEqual(result.removed, []);
    assert.equal(result.kept, 1);
    assert.deepEqual(result.errors, []);
    assert.equal(await fsp.readFile(sentinel, 'utf8'), 'do not delete');
    assert.ok(await fsp.lstat(link));
  } finally {
    await fsp.rm(link, { force: true }).catch(() => {});
    await fsp.rm(base, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
  }
});

test('reapOrphans: a missing directory is a safe no-op', async () => {
  const dir = path.join(os.tmpdir(), `arbiter-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const result = await reapOrphans({ dir });
  assert.deepEqual(result, { scanned: 0, removed: [], kept: 0, errors: [] });

  const empty = await reapOrphans({});
  assert.deepEqual(empty, { scanned: 0, removed: [], kept: 0, errors: [] });
});
