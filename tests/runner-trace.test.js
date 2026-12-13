import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Tracer, newTraceId } from '../src/runner/trace.js';
import { isUlid } from '../src/runner/ids.js';

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function assertJsonSafe(record) {
  let json;
  assert.doesNotThrow(() => {
    json = JSON.stringify(record);
  });
  assert.equal(typeof json, 'string');
  assert.ok(Buffer.byteLength(json, 'utf8') <= 4096, `record was ${Buffer.byteLength(json, 'utf8')} bytes`);
  assert.doesNotThrow(() => JSON.parse(json));
  return JSON.parse(json);
}

describe('Tracer start/finish', () => {
  it('correlates a span start and end under one trace', () => {
    const tracer = new Tracer({ now: () => 1000 });
    const span = tracer.start('exec.run', { argv: ['nmap', '-sV'] });

    assert.equal(typeof span.trace_id, 'string');
    assert.match(span.trace_id, ULID_PATTERN);
    assert.equal(typeof span.span_id, 'string');
    assert.match(span.span_id, ULID_PATTERN);
    assert.notEqual(span.span_id, span.trace_id);
    assert.equal(span.op, 'exec.run');
    assert.equal(span.started_at, 1000);
    assert.equal(span.seq, 1);

    const end = tracer.finish(span, { bytes: 12 });
    assert.equal(end.kind, 'span.end');
    assert.equal(end.trace_id, span.trace_id);
    assert.equal(end.span_id, span.span_id);
    assert.equal(end.op, 'exec.run');
    assert.equal(end.ok, true);
    assert.equal(end.bytes, 12);
    assert.equal(end.ts, 1000);
    assert.equal(end.duration_ms, 0);
    assert.equal(end.seq, 2);

    const { events, next_since: nextSince, dropped } = tracer.list({ since: 0 });
    assert.equal(events.length, 2);
    assert.equal(nextSince, 2);
    assert.equal(dropped, 0);

    const start = events[0];
    assert.equal(start.kind, 'span.start');
    assert.equal(start.seq, 1);
    assert.equal(start.ts, 1000);
    assert.equal(start.trace_id, span.trace_id);
    assert.equal(start.span_id, span.span_id);
    assert.equal(start.op, 'exec.run');
    assert.deepEqual(start.argv, ['nmap', '-sV']);
    assert.equal(events[1].kind, 'span.end');
  });

  it('computes duration from the injected clock', () => {
    let clock = 5000;
    const tracer = new Tracer({ now: () => clock });
    const span = tracer.start('slow');
    clock += 123.456;
    const end = tracer.finish(span);
    assert.equal(end.duration_ms, 123.46);
    assert.equal(end.ts, 5123.456);
    assert.equal(end.bytes, 0);
  });

  it('clamps duration at zero when the clock moves backwards', () => {
    let clock = 5000;
    const tracer = new Tracer({ now: () => clock });
    const span = tracer.start('backwards');
    clock = 100;
    assert.equal(tracer.finish(span).duration_ms, 0);
  });

  it('is idempotent per span: the second finish returns the first end record', () => {
    const tracer = new Tracer();
    const span = tracer.start('once');
    const first = tracer.finish(span, { ok: false, error: new Error('boom') });
    const second = tracer.finish(span, { ok: true, bytes: 999 });

    assert.equal(second, first);
    assert.equal(first.ok, false);
    assert.equal(first.error.name, 'Error');
    assert.equal(first.error.message, 'boom');

    const ends = tracer.list().events.filter((record) => record.kind === 'span.end');
    assert.equal(ends.length, 1);
  });
});

describe('Tracer events', () => {
  it('attaches an event to a span by id', () => {
    const tracer = new Tracer({ now: () => 2000 });
    const span = tracer.start('exec');
    const record = tracer.event('stdout', { chunk: 'hi' }, { span });

    assert.equal(record.kind, 'event');
    assert.equal(record.event, 'stdout');
    assert.equal(record.trace_id, span.trace_id);
    assert.equal(record.span_id, span.span_id);
    assert.equal(record.chunk, 'hi');
    assert.equal(record.ts, 2000);
    assert.equal(record.seq, span.seq + 1);
  });

  it('joins a trace from fields and leaves unknown ids null', () => {
    const tracer = new Tracer();
    const joined = tracer.event('note', { trace_id: 'trace-1' });
    assert.equal(joined.trace_id, 'trace-1');
    assert.equal(joined.span_id, null);

    const orphan = tracer.event('note');
    assert.equal(orphan.trace_id, null);
    assert.equal(orphan.span_id, null);
  });

  it('filters list by trace_id', () => {
    const tracer = new Tracer();
    const a = tracer.start('a');
    tracer.event('a-mid', {}, { span: a });
    tracer.finish(a);

    const b = tracer.start('b');
    tracer.finish(b);

    const onlyA = tracer.list({ trace_id: a.trace_id });
    assert.deepEqual(onlyA.events.map((record) => record.seq), [1, 2, 3]);
    assert.deepEqual(onlyA.events.map((record) => record.kind), ['span.start', 'event', 'span.end']);
    assert.ok(onlyA.events.every((record) => record.trace_id === a.trace_id));

    const onlyB = tracer.list({ trace_id: b.trace_id });
    assert.equal(onlyB.events.length, 2);
    assert.ok(onlyB.events.every((record) => record.trace_id === b.trace_id));

    assert.deepEqual(tracer.list({ trace_id: 'missing' }).events, []);
  });
});

describe('Tracer ring buffer', () => {
  it('evicts oldest records, counts drops, and keeps seq monotonic', () => {
    const tracer = new Tracer({ maxEvents: 3 });
    for (let i = 0; i < 5; i += 1) tracer.event(`e${i}`);

    const page = tracer.list({ since: 0, limit: 100 });
    assert.deepEqual(page.events.map((record) => record.seq), [3, 4, 5]);
    assert.deepEqual(page.events.map((record) => record.event), ['e2', 'e3', 'e4']);
    assert.equal(page.dropped, 2);
    assert.deepEqual(tracer.snapshot(), {
      events: 3,
      dropped: 2,
      oldest_seq: 3,
      newest_seq: 5,
    });
  });

  it('never reuses a sequence number after eviction or clear', () => {
    const tracer = new Tracer({ maxEvents: 2 });
    tracer.event('a');
    tracer.event('b');
    tracer.event('c');
    assert.deepEqual(tracer.list().events.map((record) => record.seq), [2, 3]);

    tracer.clear();
    assert.equal(tracer.event('d').seq, 4);
    assert.deepEqual(tracer.snapshot(), {
      events: 1,
      dropped: 0,
      oldest_seq: 4,
      newest_seq: 4,
    });
  });

  it('pages oldest-first with an exclusive since cursor', () => {
    const tracer = new Tracer();
    for (let i = 1; i <= 5; i += 1) tracer.event(`e${i}`);

    const first = tracer.list({ since: 0, limit: 2 });
    assert.deepEqual(first.events.map((record) => record.seq), [1, 2]);
    assert.equal(first.next_since, 2);

    const second = tracer.list({ since: first.next_since, limit: 2 });
    assert.deepEqual(second.events.map((record) => record.seq), [3, 4]);
    assert.equal(second.next_since, 4);

    const third = tracer.list({ since: second.next_since, limit: 2 });
    assert.deepEqual(third.events.map((record) => record.seq), [5]);
    assert.equal(third.next_since, 5);

    const empty = tracer.list({ since: third.next_since });
    assert.deepEqual(empty.events, []);
    assert.equal(empty.next_since, 5);

    // A since equal to the newest seq returns nothing, not the newest again.
    assert.deepEqual(tracer.list({ since: 5 }).events, []);
  });

  it('returns an empty page for a zero limit', () => {
    const tracer = new Tracer();
    tracer.event('one');
    const page = tracer.list({ since: 0, limit: 0 });
    assert.deepEqual(page.events, []);
    assert.equal(page.next_since, 0);
  });

  it('clears events and counters', () => {
    const tracer = new Tracer();
    tracer.event('one');
    tracer.event('two');
    assert.equal(tracer.snapshot().events, 2);

    tracer.clear();
    assert.deepEqual(tracer.snapshot(), {
      events: 0,
      dropped: 0,
      oldest_seq: null,
      newest_seq: null,
    });
    assert.deepEqual(tracer.list(), { events: [], next_since: 0, dropped: 0 });
  });
});

describe('Tracer record safety', () => {
  it('caps strings at 400 characters', () => {
    const tracer = new Tracer();
    const record = tracer.event('note', { text: 'a'.repeat(1000) });
    assert.equal(record.text.length, 400);
    assertJsonSafe(record);
  });

  it('caps records at 4 KiB by replacing oversized fields', () => {
    const tracer = new Tracer();
    const payload = {};
    for (let i = 0; i < 60; i += 1) payload[`k${i}`] = 'x'.repeat(400);

    const record = tracer.event('huge', { payload, small: 1 });
    const json = JSON.stringify(record);
    const bytes = Buffer.byteLength(json, 'utf8');

    assert.ok(bytes <= 4096, `record was ${bytes} bytes`);
    assert.equal(record.kind, 'event');
    assert.equal(record.event, 'huge');
    assert.equal(record.small, 1);
    assert.equal(record.payload.truncated, true);
    assert.equal(typeof record.payload.bytes, 'number');
    assert.ok(record.payload.bytes > 4096);
    assertJsonSafe(record);
  });

  it('is JSON-serialisable under nested, cyclic and exotic input', () => {
    const tracer = new Tracer();
    const span = tracer.start('exotic');

    const cyclic = { name: 'root' };
    cyclic.self = cyclic;
    const nested = { a: { b: { c: { d: { e: 'deep' } } } } };

    const record = tracer.event('weird', {
      cyclic,
      nested,
      big: 10n,
      missing: undefined,
      fn() {},
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      when: new Date(0),
      map: new Map([['k', 'v']]),
      set: new Set([1, 2]),
      buf: Buffer.from('abc'),
      error: new Error('nope'),
    }, { span });

    const roundTrip = assertJsonSafe(record);
    assert.deepEqual(roundTrip, record);

    assert.equal(record.cyclic.self, '[Circular]');
    assert.equal(record.big, '10');
    assert.equal('missing' in record, false);
    assert.equal('fn' in record, false);
    assert.equal(record.nan, null);
    assert.equal(record.inf, null);
    assert.equal(record.when, '1970-01-01T00:00:00.000Z');
    assert.equal(record.map.k, 'v');
    assert.deepEqual(record.set, [1, 2]);
    assert.equal(record.buf.binary, true);
    assert.equal(record.buf.bytes, 3);
    assert.equal(record.nested.a.b.c, '[Depth]');
    assert.equal(record.error.message, 'nope');
    assert.equal(record.trace_id, span.trace_id);
    assert.equal(record.span_id, span.span_id);
  });

  it('never throws on malformed input', () => {
    const tracer = new Tracer({ maxEvents: 'nope' });

    assert.doesNotThrow(() => tracer.start());
    assert.doesNotThrow(() => tracer.event(null, null, null));
    assert.doesNotThrow(() => tracer.finish(null, { ok: 'no', fields: 7 }));
    assert.doesNotThrow(() => tracer.list({ since: 'x', limit: -5 }));

    const record = tracer.event(undefined, undefined);
    assert.equal(record.event, 'unknown');

    const start = tracer.start();
    assert.equal(start.op, 'unknown');
    assert.match(start.trace_id, ULID_PATTERN);

    const end = tracer.finish({ trace_id: 42, span_id: undefined, op: {}, started_at: 'x' });
    assert.equal(end.trace_id, '42');
    assert.match(end.span_id, ULID_PATTERN);
    assert.equal(end.op, '[object Object]');
    assert.equal(end.duration_ms, 0);
  });
});

describe('newTraceId', () => {
  it('returns a unique ULID', () => {
    const first = newTraceId();
    const second = newTraceId();
    assert.match(first, ULID_PATTERN);
    assert.equal(isUlid(first), true);
    assert.equal(isUlid(second), true);
    assert.notEqual(first, second);
  });
});
