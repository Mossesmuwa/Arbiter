/* Hash-chained, append-only runner audit log.
 *
 * Every record is a JSONL line of the shape
 *
 *   {seq, ts, prev_hash, hash, entry}
 *
 * where `hash = sha256(prev_hash + "\n" + canonicalJSON(entry))` and seq 1 has
 * `prev_hash = "genesis"`. Because the entry is canonicalised (object keys
 * sorted recursively) the chain can be re-verified byte-for-byte after a
 * restart, on another machine, or by an external tool.
 *
 * Storage rules:
 * - Writes are serialised through a promise queue, so concurrent callers can
 *   never interleave and seq strictly increments.
 * - A missing file is not an error on read: replay/verify return empty.
 * - Each line is capped at 64 KiB. Oversized string fields are replaced with
 *   `{truncated:true,bytes}` *before* hashing, so the stored entry is exactly
 *   what the chain covers. If a single record still cannot fit, it is replaced
 *   with a small truncation summary.
 * - Redaction is the caller's job. This module stores exactly what it is given;
 *   redact before calling `append`.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_LINE_BYTES = 64 * 1024;
const MAX_STRING_BYTES = 8 * 1024;
const MIN_STRING_BYTES = 256;
const ENTRY_BUDGET_BYTES = MAX_LINE_BYTES - 512;

function utf8Length(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === 'object') {
    if (typeof value.toJSON === 'function') return canonicalize(value.toJSON());
    const output = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined || typeof item === 'function') continue;
      output[key] = canonicalize(item);
    }
    return output;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

/** Deterministic JSON: sorted object keys, dropped undefined, no whitespace. */
export function canonicalJSON(value) {
  const text = JSON.stringify(canonicalize(value === undefined ? null : value));
  return text === undefined ? 'null' : text;
}

export function hashRecord(prevHash, entry) {
  return crypto
    .createHash('sha256')
    .update(`${prevHash}\n${canonicalJSON(entry)}`, 'utf8')
    .digest('hex');
}

function shrink(value, budget) {
  if (typeof value === 'string') {
    const bytes = utf8Length(value);
    return bytes > budget ? { truncated: true, bytes } : value;
  }
  if (Array.isArray(value)) return value.map((item) => shrink(item, budget));
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) output[key] = shrink(item, budget);
    return output;
  }
  return value;
}

/** Apply the 64 KiB line cap. Returns the entry that will actually be stored. */
export function capEntry(input) {
  const original = input === undefined ? null : input;
  let candidate = original;
  let text;
  try {
    text = JSON.stringify(original);
  } catch {
    candidate = { truncated: true, bytes: 0, error: 'unserializable' };
    text = JSON.stringify(candidate);
  }
  if (text === undefined) {
    candidate = null;
    text = 'null';
  }

  let budget = MAX_STRING_BYTES;
  while (utf8Length(text) > ENTRY_BUDGET_BYTES && budget > MIN_STRING_BYTES) {
    budget = Math.max(MIN_STRING_BYTES, Math.floor(budget / 2));
    candidate = shrink(original, budget);
    text = JSON.stringify(candidate);
    if (text === undefined) {
      candidate = { truncated: true, bytes: 0 };
      text = JSON.stringify(candidate);
    }
  }

  if (utf8Length(text) > ENTRY_BUDGET_BYTES) {
    candidate = {
      truncated: true,
      bytes: utf8Length(text),
      keys: original && typeof original === 'object'
        ? Object.keys(original).slice(0, 32).map((key) => String(key).slice(0, 64))
        : [],
    };
  }
  return candidate;
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return new Date(0).toISOString();
  return date.toISOString();
}

function parseLine(buffer) {
  const text = buffer.toString('utf8').trim();
  if (!text) return null;
  try {
    const record = JSON.parse(text);
    if (!record || typeof record !== 'object' || !Number.isInteger(record.seq)) return null;
    return record;
  } catch {
    return null;
  }
}

export class RunnerAudit {
  constructor(filePath, { logger = null, clock = Date.now } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.clock = typeof clock === 'function' ? clock : Date.now;
    this._seq = 0;
    this._lastHash = 'genesis';
    this._queue = Promise.resolve();
    this._fd = null;
    this._index = null;

    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    } catch (error) {
      logger?.warn?.('runner audit mkdir failed', error);
    }
    try {
      this._fd = fs.openSync(filePath, 'a');
    } catch (error) {
      logger?.warn?.('runner audit open failed', error);
      this._fd = null;
    }
    this._resumeChain();
  }

  _resumeChain() {
    let buffer;
    try {
      buffer = fs.readFileSync(this.filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn?.('runner audit read failed', error);
      return;
    }
    let offset = 0;
    while (offset < buffer.length) {
      const newline = buffer.indexOf(0x0a, offset);
      if (newline === -1) break;
      const record = parseLine(buffer.subarray(offset, newline));
      offset = newline + 1;
      if (!record) {
        this.logger?.warn?.('runner audit found an unreadable record while resuming');
        continue;
      }
      this._seq = record.seq;
      this._lastHash = record.hash;
    }
  }

  _timestamp() {
    try {
      return toIso(this.clock());
    } catch {
      return new Date(0).toISOString();
    }
  }

  /**
   * Append one entry. Serialised: seq increments by exactly one per call.
   * Resolves to {seq, hash, ts}. Rejects only if the file cannot be written.
   */
  append(entry) {
    const run = async () => {
      const ts = this._timestamp();
      const stored = capEntry(entry);
      const seq = this._seq + 1;
      const prevHash = seq === 1 ? 'genesis' : this._lastHash;
      const hash = hashRecord(prevHash, stored);
      const record = { seq, ts, prev_hash: prevHash, hash, entry: stored };
      const line = `${JSON.stringify(record)}\n`;
      if (this._fd === null) throw new Error('runner audit file is not open');
      fs.writeSync(this._fd, line, null, 'utf8');
      this._seq = seq;
      this._lastHash = hash;
      return { seq, hash, ts };
    };

    const next = this._queue.then(run, run);
    this._queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  _ensureIndex() {
    let stat;
    try {
      stat = fs.statSync(this.filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn?.('runner audit stat failed', error);
      this._index = null;
      return { size: 0, mtimeMs: 0, lines: [], tailStart: 0 };
    }

    const cache = this._index;
    if (cache && cache.size === stat.size && cache.mtimeMs === stat.mtimeMs) return cache;

    const incremental = Boolean(cache && stat.size > cache.size);
    const lines = incremental ? cache.lines.slice() : [];
    const start = incremental ? cache.tailStart : 0;

    let buffer;
    try {
      buffer = this._readRange(start, stat.size);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn?.('runner audit read failed', error);
      this._index = null;
      return { size: 0, mtimeMs: 0, lines: [], tailStart: 0 };
    }

    let offset = 0;
    while (offset < buffer.length) {
      const newline = buffer.indexOf(0x0a, offset);
      if (newline === -1) break;
      const record = parseLine(buffer.subarray(offset, newline));
      if (record) {
        lines.push({ seq: record.seq, start: start + offset, end: start + newline + 1 });
      }
      offset = newline + 1;
    }

    this._index = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      lines,
      tailStart: start + offset,
    };
    return this._index;
  }

  _readRange(start, end) {
    const length = Math.max(0, end - start);
    const buffer = Buffer.alloc(length);
    if (length === 0) return buffer;
    const fd = fs.openSync(this.filePath, 'r');
    try {
      let read = 0;
      while (read < length) {
        const count = fs.readSync(fd, buffer, read, length - read, start + read);
        if (count <= 0) break;
        read += count;
      }
      return read === length ? buffer : buffer.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Page the log. `since` is an exclusive lower bound on seq. Reads the file on
   * every call; only line offsets are cached.
   */
  async replay({ since = 0, limit = 100 } = {}) {
    const sinceSeq = Number.isFinite(Number(since)) ? Math.max(0, Math.trunc(Number(since))) : 0;
    const max = Number.isFinite(Number(limit)) ? Math.min(1000, Math.max(1, Math.trunc(Number(limit)))) : 100;

    const index = this._ensureIndex();
    const { lines } = index;
    if (!lines.length) return { entries: [], next_since: sinceSeq };

    let low = 0;
    let high = lines.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (lines[mid].seq > sinceSeq) high = mid;
      else low = mid + 1;
    }

    const selected = lines.slice(low, low + max);
    if (!selected.length) return { entries: [], next_since: sinceSeq };

    let buffer;
    try {
      buffer = this._readRange(selected[0].start, selected[selected.length - 1].end);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn?.('runner audit replay failed', error);
      return { entries: [], next_since: sinceSeq };
    }

    const entries = [];
    for (const line of selected) {
      const record = parseLine(buffer.subarray(line.start - selected[0].start, line.end - selected[0].start));
      if (record) entries.push(record);
    }
    const nextSince = entries.length ? entries[entries.length - 1].seq : sinceSeq;
    return { entries, next_since: nextSince };
  }

  /**
   * Recompute the whole chain from disk. A truncated or corrupt final line is
   * reported as a bad seq instead of throwing.
   */
  async verify() {
    await this._queue;
    let buffer;
    try {
      buffer = fs.readFileSync(this.filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn?.('runner audit verify failed', error);
      return { ok: true, entries: 0, first_bad_seq: null };
    }

    let offset = 0;
    let expected = 1;
    let prevHash = 'genesis';
    let verified = 0;

    while (offset < buffer.length) {
      const newline = buffer.indexOf(0x0a, offset);
      const lineEnd = newline === -1 ? buffer.length : newline;
      const record = parseLine(buffer.subarray(offset, lineEnd));
      offset = newline === -1 ? buffer.length : newline + 1;

      if (!record) return { ok: false, entries: verified, first_bad_seq: expected };
      if (record.seq !== expected) return { ok: false, entries: verified, first_bad_seq: expected };
      if (record.prev_hash !== prevHash) return { ok: false, entries: verified, first_bad_seq: expected };
      if (record.hash !== hashRecord(record.prev_hash, record.entry)) {
        return { ok: false, entries: verified, first_bad_seq: expected };
      }
      verified += 1;
      prevHash = record.hash;
      expected += 1;
    }

    return { ok: true, entries: verified, first_bad_seq: null };
  }

  async close() {
    try {
      await this._queue;
    } catch {
      /* queue never rejects */
    }
    if (this._fd !== null) {
      try {
        fs.closeSync(this._fd);
      } catch {
        /* already closed */
      }
      this._fd = null;
    }
  }
}
