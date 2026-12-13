/* Runner health probes: disk, process count, aggregate health and orphan reaping.
 *
 * Every probe is bounded and non-destructive. When a probe cannot answer it
 * says so (`count:null`, `method:"unavailable"`, an `error` on a volume) instead
 * of guessing, and an unknown value is never reported as unhealthy.
 *
 * `reapOrphans` only removes direct child directories of the given directory
 * whose name looks like a runner session id, that are older than the cutoff,
 * and that are real directories (never symlinks or junctions). It never
 * recurses outside `dir`.
 *
 * Optional thresholds can be supplied as `config.runner.health`
 * (`minFreeBytes`, `maxProcesses`, `maxRssBytes`, `timeoutMs`) for tests and
 * explicit operator overrides. Without it the documented defaults apply:
 * 100 MiB free, 500 processes, 2 GiB RSS.
 */

import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LOW_DISK_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_PROCESSES = 500;
const PROCESS_PROBE_TIMEOUT_MS = 3000;
const HIGH_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
const ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// A ULID session id, or an explicit `sess-*` / `session-*` id.
const ULID_DIR = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SESSION_DIR = /^(?:sess|session)-[A-Za-z0-9_-]{4,80}$/;

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function errorCode(error) {
  return error && typeof error.code === 'string' && error.code ? error.code : 'EUNKNOWN';
}

function dedupePaths(values) {
  const out = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text) continue;
    const resolved = path.resolve(text);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/**
 * Probe free space on each path. Missing/unreadable paths are reported in
 * `volumes` with an `error` code but do not fail the probe on their own; `ok`
 * is false only when a volume that answered has less than `minFreeBytes` free.
 */
export async function diskHealth({ paths = [], minFreeBytes = LOW_DISK_BYTES } = {}) {
  const min = Math.max(0, numberOr(minFreeBytes, LOW_DISK_BYTES));
  const requested = Array.isArray(paths) ? dedupePaths(paths) : [];
  const targets = requested.length ? requested : dedupePaths([os.homedir(), os.tmpdir()]);
  const volumes = [];
  let ok = true;

  for (const target of targets) {
    try {
      const stats = await fsp.statfs(target);
      const blockSize = numberOr(stats.bsize, 0);
      // bavail is space available to an unprivileged process; bfree includes
      // blocks reserved for root.
      const freeBytes = Math.max(0, Math.trunc(numberOr(stats.bavail, 0) * blockSize));
      const totalBytes = Math.max(0, Math.trunc(numberOr(stats.blocks, 0) * blockSize));
      volumes.push({ path: target, free_bytes: freeBytes, total_bytes: totalBytes });
      if (freeBytes < min) ok = false;
    } catch (error) {
      volumes.push({ path: target, error: errorCode(error) });
    }
  }

  return { ok, min_free_bytes: min, volumes };
}

/**
 * Count running processes with a bounded, read-only OS command. Failure is
 * reported as `count:null` / `method:"unavailable"` and is not unhealthy,
 * because not knowing the count is different from knowing it is too high.
 */
export async function processHealth({ maxProcesses = DEFAULT_MAX_PROCESSES, timeoutMs = PROCESS_PROBE_TIMEOUT_MS } = {}) {
  const max = Math.trunc(numberOr(maxProcesses, DEFAULT_MAX_PROCESSES));
  const timeout = Math.max(1, Math.trunc(numberOr(timeoutMs, PROCESS_PROBE_TIMEOUT_MS)));
  const windows = process.platform === 'win32';
  const command = windows ? 'tasklist' : 'ps';
  const args = windows ? ['/fo', 'csv', '/nh'] : ['-eo', 'pid='];

  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    });
    const count = String(stdout)
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    return { ok: count <= max, count, max, method: windows ? 'tasklist' : 'ps' };
  } catch (error) {
    const detail = error && error.killed
      ? `timed out after ${timeout}ms`
      : (error && error.code) || (error && error.message) || 'unknown error';
    return {
      ok: true,
      count: null,
      max,
      method: 'unavailable',
      notes: [
        `${command} probe failed: ${detail}`,
        'process count is unknown; unknown is not treated as unhealthy',
      ],
    };
  }
}

function healthSettings(config) {
  const runner = config && typeof config === 'object' && !Array.isArray(config) && config.runner
    && typeof config.runner === 'object' && !Array.isArray(config.runner)
    ? config.runner
    : {};
  const raw = runner.health && typeof runner.health === 'object' && !Array.isArray(runner.health)
    ? runner.health
    : {};
  return {
    minFreeBytes: Math.max(0, numberOr(raw.minFreeBytes, LOW_DISK_BYTES)),
    maxProcesses: Math.trunc(numberOr(raw.maxProcesses, DEFAULT_MAX_PROCESSES)),
    maxRssBytes: Math.max(0, numberOr(raw.maxRssBytes, HIGH_MEMORY_BYTES)),
    timeoutMs: Math.max(1, Math.trunc(numberOr(raw.timeoutMs, PROCESS_PROBE_TIMEOUT_MS))),
  };
}

/**
 * Aggregate health. `reasons` contains stable strings (`low-disk`,
 * `too-many-processes`, `high-memory`) for every failed check. Never throws:
 * a probe that explodes becomes an explicit unknown or a failed sub-result,
 * not an exception.
 */
export async function runnerHealth({ config, sessions = 0, execs = 0, running = 0, extraPaths = [] } = {}) {
  let settings;
  try {
    settings = healthSettings(config);
  } catch {
    settings = {
      minFreeBytes: LOW_DISK_BYTES,
      maxProcesses: DEFAULT_MAX_PROCESSES,
      maxRssBytes: HIGH_MEMORY_BYTES,
      timeoutMs: PROCESS_PROBE_TIMEOUT_MS,
    };
  }
  const reasons = [];

  let disk;
  try {
    disk = await diskHealth({
      paths: Array.isArray(extraPaths) ? extraPaths : [],
      minFreeBytes: settings.minFreeBytes,
    });
  } catch (error) {
    disk = {
      ok: false,
      min_free_bytes: settings.minFreeBytes,
      volumes: [],
      error: errorCode(error),
    };
  }

  let processes;
  try {
    processes = await processHealth({
      maxProcesses: settings.maxProcesses,
      timeoutMs: settings.timeoutMs,
    });
  } catch (error) {
    processes = {
      ok: true,
      count: null,
      max: settings.maxProcesses,
      method: 'unavailable',
      notes: [`process probe threw: ${errorCode(error)}`, 'process count is unknown; unknown is not treated as unhealthy'],
    };
  }

  if (!disk.ok) reasons.push('low-disk');
  if (!processes.ok) reasons.push('too-many-processes');

  let memory = { rss_bytes: 0, heap_used_bytes: 0 };
  try {
    const usage = process.memoryUsage();
    memory = {
      rss_bytes: Math.max(0, Math.trunc(numberOr(usage.rss, 0))),
      heap_used_bytes: Math.max(0, Math.trunc(numberOr(usage.heapUsed, 0))),
    };
  } catch {
    /* keep the explicit zeroes */
  }
  if (memory.rss_bytes > settings.maxRssBytes) reasons.push('high-memory');

  let uptime = 0;
  try {
    uptime = Math.max(0, Math.round(process.uptime() * 1000));
  } catch {
    uptime = 0;
  }

  return {
    ok: reasons.length === 0,
    reasons,
    disk,
    processes,
    uptime_ms: uptime,
    memory,
    sessions,
    execs,
    running,
  };
}

/**
 * Remove stale runner session directories directly under `dir`.
 *
 * A candidate must (a) be a direct child, (b) match the ULID or session-id
 * shape, (c) be a real directory (lstat, not a symlink/junction), and (d) have
 * an `mtimeMs` strictly older than `now - maxAgeMs`. Everything else is kept.
 * Missing `dir` is a successful no-op. Removed names are sorted.
 */
export async function reapOrphans({ dir, maxAgeMs = ORPHAN_MAX_AGE_MS, now = Date.now() } = {}) {
  const result = { scanned: 0, removed: [], kept: 0, errors: [] };
  if (typeof dir !== 'string' || !dir.trim()) return result;

  const root = path.resolve(dir);
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return result;
    result.errors.push({
      name: null,
      error: errorCode(error),
      message: error && error.message ? String(error.message) : 'readdir failed',
    });
    return result;
  }

  const maxAge = Math.max(0, numberOr(maxAgeMs, ORPHAN_MAX_AGE_MS));
  const cutoff = numberOr(now, Date.now()) - maxAge;

  for (const entry of entries) {
    result.scanned += 1;
    const name = entry.name;
    if (typeof name !== 'string' || !(ULID_DIR.test(name) || SESSION_DIR.test(name))) {
      result.kept += 1;
      continue;
    }

    const full = path.join(root, name);
    // Defensive: a direct child can never escape `dir`.
    if (path.dirname(full) !== root) {
      result.kept += 1;
      continue;
    }

    try {
      const stat = await fsp.lstat(full);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !(stat.mtimeMs < cutoff)) {
        result.kept += 1;
        continue;
      }
      await fsp.rm(full, { recursive: true, force: true });
      result.removed.push(name);
    } catch (error) {
      result.kept += 1;
      result.errors.push({
        name,
        error: errorCode(error),
        message: error && error.message ? String(error.message) : 'reap failed',
      });
    }
  }

  result.removed.sort();
  return result;
}

export default runnerHealth;
