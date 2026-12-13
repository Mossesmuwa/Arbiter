/* Text-first stream capture with UTF-8 pinning, bounded memory and spill.
 *
 * Frames never split a multibyte character: decoding goes through
 * node:string_decoder, and retained/spilled text is sliced on character
 * boundaries. Offsets are byte offsets in the original output stream.
 */

import { StringDecoder } from 'node:string_decoder';

const HEAD_BYTES = 4096;
const DEFAULT_WINDOW = 262_144;
const STREAMS = ['stdout', 'stderr'];

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

/** Split `text` into (at most) `max` UTF-8 bytes and the remainder. */
function takeBytes(text, max) {
  const total = byteLength(text);
  if (max <= 0) return { text: '', rest: text, bytes: 0 };
  if (total <= max) return { text, rest: '', bytes: total };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(text.slice(0, mid)) <= max) low = mid;
    else high = mid - 1;
  }
  // Never end between the two halves of a surrogate pair.
  if (low > 0 && low < text.length) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) low -= 1;
  }
  const head = text.slice(0, low);
  return { text: head, rest: text.slice(low), bytes: byteLength(head) };
}

export class StreamCapture {
  constructor({ maxOutputBytes = 1_048_576, spill = null, onFrame = null, windowBytes = DEFAULT_WINDOW } = {}) {
    const cap = Number(maxOutputBytes);
    this.maxOutputBytes = Number.isFinite(cap) ? Math.max(0, Math.trunc(cap)) : 1_048_576;
    this.spill = spill && typeof spill.write === 'function' ? spill : null;
    this.onFrame = typeof onFrame === 'function' ? onFrame : null;
    this.windowBytes = Number.isFinite(Number(windowBytes)) ? Math.max(0, Math.trunc(Number(windowBytes))) : DEFAULT_WINDOW;
    this.credit = this.windowBytes;

    this.seq = 0;
    this.bytesStdout = 0;
    this.bytesStderr = 0;
    this.retainedBytes = 0;
    this.chunks = [];
    this.head = '';
    this.headBytes = 0;
    this.truncated = false;
    this.ended = false;

    this.streamOffset = { stdout: 0, stderr: 0 };
    this.decoders = {
      stdout: new StringDecoder('utf8'),
      stderr: new StringDecoder('utf8'),
    };
  }

  push(stream, chunk) {
    const name = stream === 'stderr' ? 'stderr' : 'stdout';
    const raw = this._toBuffer(chunk);
    if (this.ended) {
      return { seq: this.seq, offset: this.streamOffset[name], bytes: 0 };
    }
    const size = raw.length;
    if (name === 'stdout') this.bytesStdout += size;
    else this.bytesStderr += size;
    this._useCredit(size);

    const text = this.decoders[name].write(raw);
    const frame = this._record(name, text);
    return {
      seq: frame ? frame.seq : this.seq,
      offset: frame ? frame.offset : this.streamOffset[name],
      bytes: size,
    };
  }

  bytes(stream) {
    if (stream === 'stdout') return this.bytesStdout;
    if (stream === 'stderr') return this.bytesStderr;
    return this.bytesStdout + this.bytesStderr;
  }

  ack(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return this.window();
    this.credit = Math.min(this.windowBytes, this.credit + Math.trunc(n));
    return this.window();
  }

  window() {
    return Math.max(0, this.credit);
  }

  read({ offset = 0, limit = 65_536 } = {}) {
    const all = Buffer.from(this.chunks.join(''), 'utf8');
    const total = all.length;
    let start = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0;
    start = Math.min(start, total);
    // If an offset lands inside a multibyte character, move forward to the
    // next character boundary rather than returning a broken sequence.
    while (start < total && (all[start] & 0xc0) === 0x80) start += 1;
    let len = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 65_536;
    let end = Math.min(total, start + len);
    while (end > start && end < total && (all[end] & 0xc0) === 0x80) end -= 1;
    const data = all.subarray(start, end).toString('utf8');
    const atEnd = end >= total;
    return {
      offset: start,
      next_offset: end,
      eof: atEnd && (this.truncated || this.ended),
      encoding: 'utf8',
      binary: false,
      data,
    };
  }

  summary() {
    return {
      bytes_stdout: this.bytesStdout,
      bytes_stderr: this.bytesStderr,
      bytes_total: this.bytesStdout + this.bytesStderr,
      truncated: this.truncated,
      spill_path: this.truncated && this.spill && typeof this.spill.path === 'string' ? this.spill.path : null,
      head: this.head,
      seq: this.seq,
    };
  }

  async end() {
    if (this.ended) return this.summary();
    this.ended = true;
    for (const name of STREAMS) {
      const rest = this.decoders[name].end();
      if (rest) this._record(name, rest);
    }
    if (this.spill && typeof this.spill.end === 'function') {
      try {
        await this.spill.end();
      } catch {
        /* spill failures must not fail the capture */
      }
    }
    return this.summary();
  }

  _toBuffer(chunk) {
    if (Buffer.isBuffer(chunk)) return chunk;
    if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
    if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    throw new TypeError('StreamCapture.push expects a Buffer, Uint8Array or string');
  }

  _useCredit(size) {
    this.credit = Math.max(0, this.credit - size);
  }

  _record(name, text) {
    if (!text) return null;
    const bytes = byteLength(text);
    const offset = this.streamOffset[name];
    this.streamOffset[name] += bytes;
    this.seq += 1;
    const frame = {
      seq: this.seq,
      stream: name,
      offset,
      encoding: 'utf8',
      data: text,
      bytes,
      credit: this.window(),
    };
    this._retain(text);
    if (this.onFrame) {
      try {
        this.onFrame(frame);
      } catch {
        /* a consumer callback must not break capture */
      }
    }
    return frame;
  }

  _retain(text) {
    const bytes = byteLength(text);
    const room = Math.max(0, this.maxOutputBytes - this.retainedBytes);
    if (bytes <= room) {
      this._append(text);
      return;
    }
    if (room > 0) {
      const head = takeBytes(text, room);
      if (head.text) this._append(head.text);
      this._overflow(head.rest);
    } else {
      this._overflow(text);
    }
  }

  _overflow(text) {
    if (!text) return;
    this.truncated = true;
    if (this.spill) {
      try {
        const pending = this.spill.write(text);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch {
        /* never throw on overflow */
      }
    }
  }

  _append(text) {
    if (!text) return;
    const bytes = byteLength(text);
    this.chunks.push(text);
    this.retainedBytes += bytes;
    if (this.headBytes < HEAD_BYTES) {
      const room = takeBytes(text, HEAD_BYTES - this.headBytes);
      this.head += room.text;
      this.headBytes += room.bytes;
    }
  }
}
