/* Bounded, JSON-safe in-process tracer for the runner.
 *
 * One request is one trace: start() opens a span, event() annotates it, and
 * finish() closes it. Every record carries a monotonic `seq`, the trace and
 * span ids, and is sanitised before it enters the ring so callers can always
 * JSON.stringify it, whatever the caller passed in.
 *
 * - Ring buffer: at most `maxEvents` records. Evicted records increment
 *   `dropped`; `seq` is never reused, not even across clear().
 * - list() returns oldest-first so a caller can replay a trace from the
 *   beginning. `since` is exclusive and `next_since` is the last returned seq
 *   (or the supplied `since` when nothing matched), so polling is
 *   `list({since: next_since})`. `dropped` in a page is cumulative, not a
 *   per-page delta.
 * - Sanitising caps every string at 400 chars, object depth at 3, and each
 *   container at 64 keys/items. A record over 4 KiB has its largest
 *   non-core fields replaced with `{truncated:true,bytes}`; as a last resort
 *   (pathological key names) those fields are dropped. Core keys cannot be
 *   overridden by caller fields.
 * - finish() is idempotent per span object: the first end record is cached in
 *   a WeakMap and returned again on a second call.
 */

import { ulid } from './ids.js';

const DEFAULT_MAX_EVENTS = 2000;
const MAX_EVENTS_CAP = 100000;
const MAX_STRING = 400;
const MAX_DEPTH = 3;
const MAX_KEYS = 64;
const MAX_ARRAY_ITEMS = 64;
const MAX_RECORD_BYTES = 4 * 1024;
const DEFAULT_LIST_LIMIT = 100;

const BASE_KEYS = ['seq', 'ts', 'trace_id', 'span_id', 'kind', 'op', 'event'];
const START_RESERVED = new Set(BASE_KEYS);
const END_RESERVED = new Set([...BASE_KEYS, 'duration_ms', 'ok', 'error', 'bytes']);
const EVENT_RESERVED = new Set(BASE_KEYS);

function capString(value) {
  const text = typeof value === 'string' ? value : String(value);
  return text.length > MAX_STRING ? text.slice(0, MAX_STRING) : text;
}

function baseString(value, fallback) {
  if (typeof value === 'string') return capString(value) || fallback;
  if (value === null || value === undefined) return fallback;
  try {
    return capString(String(value)) || fallback;
  } catch {
    return fallback;
  }
}

function objectLabel(value) {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[object]';
  }
}

/* defineProperty keeps a hostile "__proto__" field from mutating prototypes. */
function define(target, key, value) {
  try {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } catch {
    /* ignore keys that cannot be defined */
  }
}

function safeError(value) {
  const out = {};
  for (const key of ['name', 'message', 'code', 'stack']) {
    let raw;
    try {
      raw = value[key];
    } catch {
      raw = undefined;
    }
    if (raw === undefined || raw === null) continue;
    define(out, key, capString(baseString(raw, '')));
  }
  if (Object.keys(out).length === 0) return capString(objectLabel(value));
  return out;
}

function sanitizeObject(value, depth, seen) {
  const out = {};
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return '[Unreadable]';
  }
  let used = 0;
  for (const key of keys) {
    if (used >= MAX_KEYS) break;
    let raw;
    try {
      raw = value[key];
    } catch {
      raw = '[Unreadable]';
    }
    if (raw === undefined) continue;
    const child = sanitizeValue(raw, depth + 1, seen);
    if (child === undefined) continue;
    define(out, capString(key), child);
    used += 1;
  }
  return out;
}

function sanitizeArray(value, depth, seen) {
  const out = [];
  let length = 0;
  try {
    length = Number(value.length);
  } catch {
    length = 0;
  }
  if (!Number.isFinite(length) || length < 0) length = 0;
  const count = Math.min(Math.floor(length), MAX_ARRAY_ITEMS);
  for (let i = 0; i < count; i += 1) {
    let raw;
    try {
      raw = value[i];
    } catch {
      raw = '[Unreadable]';
    }
    const child = sanitizeValue(raw, depth + 1, seen);
    out.push(child === undefined ? null : child);
  }
  if (length > count) out.push('[Truncated]');
  return out;
}

function sanitizeMap(value, depth, seen) {
  const out = {};
  let used = 0;
  try {
    for (const [key, item] of value) {
      if (used >= MAX_KEYS) break;
      const child = sanitizeValue(item, depth + 1, seen);
      if (child === undefined) continue;
      define(out, capString(baseString(key, 'key')), child);
      used += 1;
    }
  } catch {
    return '[Unreadable]';
  }
  return out;
}

function sanitizeSet(value, depth, seen) {
  const out = [];
  try {
    for (const item of value) {
      if (out.length >= MAX_ARRAY_ITEMS) {
        out.push('[Truncated]');
        break;
      }
      const child = sanitizeValue(item, depth + 1, seen);
      out.push(child === undefined ? null : child);
    }
  } catch {
    return '[Unreadable]';
  }
  return out;
}

function sanitizeValue(value, depth, seen) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') return capString(value);
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'boolean') return value;
  if (type === 'bigint') return capString(value.toString());
  if (type !== 'object') return undefined; // undefined, function, symbol

  if (depth > MAX_DEPTH) return '[Depth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (value instanceof Error) return safeError(value);
    if (value instanceof Date) {
      try {
        const time = value.getTime();
        return Number.isFinite(time) ? new Date(time).toISOString() : null;
      } catch {
        return null;
      }
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      const bytes = typeof value.byteLength === 'number' ? value.byteLength : 0;
      return { binary: true, bytes };
    }
    if (Array.isArray(value)) return sanitizeArray(value, depth, seen);
    if (value instanceof Map) return sanitizeMap(value, depth, seen);
    if (value instanceof Set) return sanitizeSet(value, depth, seen);
    return sanitizeObject(value, depth, seen);
  } catch {
    return '[Unreadable]';
  } finally {
    seen.delete(value);
  }
}

function sanitizeFields(fields, reserved) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  let keys;
  try {
    keys = Object.keys(fields);
  } catch {
    return out;
  }
  const seen = new WeakSet();
  let used = 0;
  for (const key of keys) {
    if (used >= MAX_KEYS) break;
    if (reserved.has(key)) continue;
    let raw;
    try {
      raw = fields[key];
    } catch {
      raw = '[Unreadable]';
    }
    if (raw === undefined) continue;
    const value = sanitizeValue(raw, 1, seen);
    if (value === undefined) continue;
    define(out, capString(key), value);
    used += 1;
  }
  return out;
}

function byteLength(value) {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? Buffer.byteLength(json, 'utf8') : 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function capRecord(record, protectedKeys) {
  let size = byteLength(record);
  if (size <= MAX_RECORD_BYTES) return record;

  const candidates = [];
  for (const key of Object.keys(record)) {
    if (protectedKeys.has(key)) continue;
    candidates.push({ key, bytes: byteLength(record[key]) });
  }
  candidates.sort((left, right) => right.bytes - left.bytes);

  for (const candidate of candidates) {
    if (size <= MAX_RECORD_BYTES) break;
    define(record, candidate.key, { truncated: true, bytes: candidate.bytes });
    size = byteLength(record);
  }

  // error is core but can be the largest thing left; keep a marker instead.
  if (size > MAX_RECORD_BYTES && record.error !== undefined) {
    define(record, 'error', { truncated: true, bytes: byteLength(record.error) });
    size = byteLength(record);
  }

  // Final fallback: pathological keys/UTF-8 can still push a record over.
  for (const candidate of candidates) {
    if (size <= MAX_RECORD_BYTES) break;
    try {
      delete record[candidate.key];
    } catch {
      /* ignore */
    }
    size = byteLength(record);
  }

  let guard = 0;
  while (size > MAX_RECORD_BYTES && guard < 32) {
    guard += 1;
    let changed = false;
    for (const key of ['trace_id', 'span_id', 'op', 'event', 'kind']) {
      const current = record[key];
      if (typeof current === 'string' && current.length > 8) {
        define(record, key, current.slice(0, Math.max(8, Math.floor(current.length / 2))));
        changed = true;
      }
    }
    const extra = record.error;
    if (typeof extra === 'string' && extra.length > 8) {
      define(record, 'error', extra.slice(0, Math.max(8, Math.floor(extra.length / 2))));
      changed = true;
    }
    if (!changed) break;
    size = byteLength(record);
  }
  return record;
}

function readRaw(source, key) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    return source[key];
  } catch {
    return undefined;
  }
}

function readId(source, key) {
  const raw = readRaw(source, key);
  if (typeof raw === 'string' && raw.length > 0) return capString(raw);
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return null;
}

function readNumber(source, key) {
  const raw = readRaw(source, key);
  if (raw === undefined || raw === null) return null;
  try {
    const value = raw instanceof Date ? raw.getTime() : Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export class Tracer {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const requested = Number(opts.maxEvents);
    this.maxEvents = Number.isFinite(requested) && requested >= 1
      ? Math.min(Math.floor(requested), MAX_EVENTS_CAP)
      : DEFAULT_MAX_EVENTS;
    this._now = typeof opts.now === 'function' ? opts.now : Date.now;
    this._buffer = new Array(this.maxEvents);
    this._head = 0;
    this._size = 0;
    this._nextSeq = 1;
    this._dropped = 0;
    this._ends = new WeakMap();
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

  _takeSeq() {
    const seq = this._nextSeq;
    this._nextSeq += 1;
    return seq;
  }

  _commit(record, fields, reserved) {
    const safe = sanitizeFields(fields, reserved);
    for (const key of Object.keys(safe)) define(record, key, safe[key]);
    capRecord(record, reserved);
    this._push(record);
    return record;
  }

  _push(record) {
    if (this._size < this.maxEvents) {
      this._buffer[(this._head + this._size) % this.maxEvents] = record;
      this._size += 1;
      return;
    }
    this._buffer[this._head] = record;
    this._head = (this._head + 1) % this.maxEvents;
    this._dropped += 1;
  }

  start(op, fields = {}) {
    const startedAt = this._safeNow();
    const safeFields = fields && typeof fields === 'object' ? fields : {};
    const traceId = readId(safeFields, 'trace_id') || newTraceId();
    const spanId = newTraceId();
    const name = baseString(op, 'unknown');
    const record = {
      seq: this._takeSeq(),
      ts: startedAt,
      trace_id: traceId,
      span_id: spanId,
      op: name,
      kind: 'span.start',
    };
    this._commit(record, safeFields, START_RESERVED);
    return {
      trace_id: traceId,
      span_id: spanId,
      op: name,
      started_at: startedAt,
      seq: record.seq,
    };
  }

  finish(span, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const target = span && typeof span === 'object' ? span : null;
    if (target) {
      const remembered = this._ends.get(target);
      if (remembered) return remembered;
    }

    const traceId = readId(target, 'trace_id') || newTraceId();
    const spanId = readId(target, 'span_id') || newTraceId();
    const name = baseString(readRaw(target, 'op'), 'unknown');
    const startedAt = readNumber(target, 'started_at');
    const finishedAt = this._safeNow();
    const elapsed = startedAt === null ? 0 : Math.max(0, finishedAt - startedAt);
    const duration = Math.round(elapsed * 100) / 100;
    const ok = opts.ok === undefined ? true : Boolean(opts.ok);

    const record = {
      seq: this._takeSeq(),
      ts: finishedAt,
      trace_id: traceId,
      span_id: spanId,
      op: name,
      kind: 'span.end',
      duration_ms: duration,
      ok,
    };

    if (opts.error !== undefined && opts.error !== null) {
      const safe = sanitizeValue(opts.error, 1, new WeakSet());
      if (safe !== undefined) define(record, 'error', safe);
    }
    const bytes = Number(opts.bytes);
    record.bytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;

    this._commit(record, opts.fields, END_RESERVED);
    if (target) this._ends.set(target, record);
    return record;
  }

  event(name, fields = {}, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const safeFields = fields && typeof fields === 'object' ? fields : {};
    const span = opts.span && typeof opts.span === 'object' ? opts.span : null;
    const traceId = (span && readId(span, 'trace_id')) || readId(safeFields, 'trace_id') || null;
    const spanId = (span && readId(span, 'span_id')) || readId(safeFields, 'span_id') || null;
    const record = {
      seq: this._takeSeq(),
      ts: this._safeNow(),
      trace_id: traceId,
      span_id: spanId,
      event: baseString(name, 'unknown'),
      kind: 'event',
    };
    return this._commit(record, safeFields, EVENT_RESERVED);
  }

  list(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const sinceValue = Number(opts.since);
    const since = Number.isFinite(sinceValue) ? sinceValue : 0;
    const limitValue = Number(opts.limit);
    const requestedLimit = Number.isFinite(limitValue) ? Math.floor(limitValue) : DEFAULT_LIST_LIMIT;
    const limit = Math.min(this.maxEvents, Math.max(0, requestedLimit));
    const filter = typeof opts.trace_id === 'string' && opts.trace_id.length > 0
      ? opts.trace_id
      : null;

    const events = [];
    for (let i = 0; i < this._size && events.length < limit; i += 1) {
      const record = this._buffer[(this._head + i) % this.maxEvents];
      if (!record || record.seq <= since) continue;
      if (filter && record.trace_id !== filter) continue;
      events.push(record);
    }
    const nextSince = events.length > 0 ? events[events.length - 1].seq : since;
    return { events, next_since: nextSince, dropped: this._dropped };
  }

  snapshot() {
    if (this._size === 0) {
      return { events: 0, dropped: this._dropped, oldest_seq: null, newest_seq: null };
    }
    const oldest = this._buffer[this._head];
    const newest = this._buffer[(this._head + this._size - 1) % this.maxEvents];
    return {
      events: this._size,
      dropped: this._dropped,
      oldest_seq: oldest.seq,
      newest_seq: newest.seq,
    };
  }

  clear() {
    this._buffer = new Array(this.maxEvents);
    this._head = 0;
    this._size = 0;
    this._dropped = 0;
    this._ends = new WeakMap();
  }
}

export function newTraceId() {
  return ulid();
}
