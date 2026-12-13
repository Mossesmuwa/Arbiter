/* Bounded in-process runner metrics.
 *
 * Per-op counters plus a fixed-size ring of latency samples (512) and a ring
 * of the last 50 outcomes used for health. Memory stays flat no matter how
 * long the runner lives or how noisy the op names are (at most 64 ops, the
 * rest aggregate into "other").
 *
 * snapshot() is JSON-safe and cheap: it only sorts the small sample windows
 * and never walks unbounded history.
 */

const MAX_OPS = 64;
const MAX_SAMPLES = 512;
const RECENT_WINDOW = 50;
const LOW_DISK_BYTES = 100 * 1024 * 1024;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.ceil(p * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return round2(sorted[index]);
}

class OpStats {
  constructor() {
    this.count = 0;
    this.errors = 0;
    this.bytes = 0;
    this.maxMs = 0;
    this.samples = new Float64Array(MAX_SAMPLES);
    this.sampleCount = 0;
    this.sampleIndex = 0;
    this.recent = new Int8Array(RECENT_WINDOW).fill(-1); // -1 empty, 1 ok, 0 error
    this.recentCount = 0;
    this.recentIndex = 0;
    this.recentErrors = 0;
  }

  record(durationMs, ok, bytes) {
    const duration = Number.isFinite(durationMs) ? Math.max(0, Number(durationMs)) : 0;
    const success = ok !== false;

    this.count += 1;
    if (!success) this.errors += 1;
    if (Number.isFinite(bytes) && bytes > 0) this.bytes += Number(bytes);
    if (duration > this.maxMs) this.maxMs = duration;

    this.samples[this.sampleIndex] = duration;
    this.sampleIndex = (this.sampleIndex + 1) % MAX_SAMPLES;
    if (this.sampleCount < MAX_SAMPLES) this.sampleCount += 1;

    const previous = this.recent[this.recentIndex];
    if (this.recentCount === RECENT_WINDOW) {
      if (previous === 0) this.recentErrors -= 1;
    } else {
      this.recentCount += 1;
    }
    this.recent[this.recentIndex] = success ? 1 : 0;
    if (!success) this.recentErrors += 1;
    this.recentIndex = (this.recentIndex + 1) % RECENT_WINDOW;
  }

  sortedSamples() {
    const values = [];
    for (let i = 0; i < this.sampleCount; i += 1) values.push(this.samples[i]);
    values.sort((a, b) => a - b);
    return values;
  }

  recentErrorRate() {
    return this.recentCount ? this.recentErrors / this.recentCount : 0;
  }

  snapshot() {
    const sorted = this.sortedSamples();
    return {
      count: this.count,
      errors: this.errors,
      error_rate: this.count ? round2(this.errors / this.count) : 0,
      p50_ms: percentile(sorted, 0.5),
      p95_ms: percentile(sorted, 0.95),
      max_ms: round2(this.maxMs),
      bytes: this.bytes,
      samples: this.sampleCount,
      recent_error_rate: round2(this.recentErrorRate()),
    };
  }
}

export class RunnerMetrics {
  constructor({ now = Date.now } = {}) {
    this._now = typeof now === 'function' ? now : Date.now;
    this.ops = new Map();
    this.startedAt = this._safeNow();
  }

  _safeNow() {
    try {
      const value = this._now();
      const time = value instanceof Date ? value.getTime() : Number(value);
      return Number.isFinite(time) ? time : Date.now();
    } catch {
      return Date.now();
    }
  }

  record(op, durationMs, ok, extra = {}) {
    let key = String(op === undefined || op === null ? 'unknown' : op).slice(0, 64) || 'unknown';
    if (!this.ops.has(key) && this.ops.size >= MAX_OPS - 1) key = 'other';
    let stats = this.ops.get(key);
    if (!stats) {
      stats = new OpStats();
      this.ops.set(key, stats);
    }
    const bytes = extra && Number.isFinite(extra.bytes) ? extra.bytes : 0;
    stats.record(durationMs, ok, bytes);
  }

  snapshot() {
    const ops = {};
    let count = 0;
    let errors = 0;
    let bytes = 0;
    for (const [key, stats] of this.ops) {
      ops[key] = stats.snapshot();
      count += stats.count;
      errors += stats.errors;
      bytes += stats.bytes;
    }
    return {
      started_at: new Date(this.startedAt).toISOString(),
      uptime_ms: Math.max(0, this._safeNow() - this.startedAt),
      ops,
      totals: {
        ops: this.ops.size,
        count,
        errors,
        error_rate: count ? round2(errors / count) : 0,
        bytes,
      },
    };
  }

  health({ sessions = 0, execs = 0, running = 0, diskFreeBytes = null } = {}) {
    const reasons = [];
    for (const [key, stats] of this.ops) {
      if (stats.recentErrorRate() > 0.5) reasons.push(`error_rate:${key}`);
    }
    const free = diskFreeBytes === null || diskFreeBytes === undefined ? null : Number(diskFreeBytes);
    const diskFree = Number.isFinite(free) ? free : null;
    if (diskFree !== null && diskFree < LOW_DISK_BYTES) reasons.push('disk_free_low');
    return {
      ok: reasons.length === 0,
      reasons,
      sessions,
      execs,
      running,
      disk_free_bytes: diskFree,
    };
  }

  reset() {
    this.ops.clear();
    this.startedAt = this._safeNow();
  }
}
