/* Runner output fidelity: binary detection, UTF-8 safe truncation, atomic
 * spill files and path-guarded ranged file reads.
 *
 * Byte counts are always measured on the UTF-8 encoding, never on JavaScript
 * string length, and every truncation is snapped back to a code-point
 * boundary so a multibyte character is either kept whole or not at all.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { RunnerError } from './errors.js';
import { assertInsideRoots, canonicalPath, expandPath, isPathInside, PathGuardError } from '../util/paths.js';

const BINARY_SAMPLE_BYTES = 8 * 1024;
const MAX_READ_LIMIT = 1024 * 1024;
const DEFAULT_READ_LIMIT = 64 * 1024;
const DEFAULT_HEAD_BYTES = 4096;

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw new RunnerError('EINVAL', 'Expected a Buffer or string');
}

/**
 * Length of the longest prefix of `buffer` that ends on a UTF-8 code-point
 * boundary. Trailing continuation bytes whose lead byte is present but whose
 * sequence is incomplete are dropped; invalid input is left untouched.
 */
function utf8SafeLength(buffer) {
  let index = buffer.length;
  let continuations = 0;
  while (index > 0 && continuations < 3 && (buffer[index - 1] & 0xc0) === 0x80) {
    index -= 1;
    continuations += 1;
  }
  if (index === 0) return buffer.length;
  const lead = buffer[index - 1];
  let needed;
  if ((lead & 0x80) === 0) needed = 1;
  else if ((lead & 0xe0) === 0xc0) needed = 2;
  else if ((lead & 0xf0) === 0xe0) needed = 3;
  else if ((lead & 0xf8) === 0xf0) needed = 4;
  else return buffer.length;
  const available = 1 + continuations;
  return available >= needed ? buffer.length : index - 1;
}

function guardPath(roots, target) {
  try {
    assertInsideRoots(roots, target);
  } catch (error) {
    if (error instanceof PathGuardError) {
      throw new RunnerError('EACCES', 'Path is outside the allowed roots', {
        hint: 'Add the root in Settings',
        details: { path: target },
      });
    }
    throw error;
  }
}

/**
 * True when the leading 8 KB look like binary data: a NUL byte anywhere, or
 * more than 30% of the sampled bytes being non-printable control characters.
 */
export function classifyBinary(buffer) {
  const head = asBuffer(buffer).subarray(0, BINARY_SAMPLE_BYTES);
  if (head.length === 0) return false;
  if (head.includes(0)) return true;
  let nonPrintable = 0;
  for (const byte of head) {
    const printable = byte >= 0x20 ? byte !== 0x7f : byte === 0x09 || byte === 0x0a || byte === 0x0d;
    if (!printable) nonPrintable += 1;
  }
  return nonPrintable / head.length > 0.3;
}

/** Pick a wire encoding for a chunk. Text mode only keeps utf8 for text data. */
export function selectEncoding(buffer, { text = true } = {}) {
  const binary = classifyBinary(buffer);
  return { encoding: text && !binary ? 'utf8' : 'base64', binary };
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateText(text, maxBytes) {
  const source = String(text ?? '');
  const buffer = Buffer.from(source, 'utf8');
  const max = Number.isFinite(Number(maxBytes)) ? Math.max(0, Math.floor(Number(maxBytes))) : 0;
  if (buffer.length <= max) {
    return { text: source, truncated: false, bytes_total: buffer.length, bytes_kept: buffer.length };
  }
  const kept = utf8SafeLength(buffer.subarray(0, max));
  return {
    text: buffer.subarray(0, kept).toString('utf8'),
    truncated: true,
    bytes_total: buffer.length,
    bytes_kept: kept,
  };
}

/** Valid UTF-8 prefix of `text` at or under `bytes` bytes. */
export function headOf(text, bytes = DEFAULT_HEAD_BYTES) {
  return truncateText(text, bytes).text;
}

/**
 * Build a sanitized, collision-resistant spill file name. The directory is
 * used only to prove containment; the result is a bare file name.
 */
export function spillName(dir, id) {
  const directory = path.resolve(String(dir ?? '.'));
  const safe = String(id ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 64) || 'spill';
  const base = `spill-${safe}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}.out`;
  const target = path.join(directory, base);
  if (path.dirname(target) !== directory || !isPathInside(directory, target)) {
    throw new RunnerError('EINVAL', 'Invalid spill file name');
  }
  return base;
}

function assertSafeSpillName(name) {
  const value = String(name ?? '');
  if (!value || value === '.' || value === '..') {
    throw new RunnerError('EINVAL', 'Invalid spill file name');
  }
  if (value !== path.basename(value) || /[\\/:]/.test(value) || path.isAbsolute(value)) {
    throw new RunnerError('EINVAL', 'Spill file name must not contain a path', { details: { name: value } });
  }
}

/**
 * Create an atomic spill sink. Chunks are appended to `<name>.part`; only
 * `finish()` renames it into place, so a reader never observes a partial file.
 */
export function createSpillSink({ dir, name, logger = null } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new RunnerError('EINVAL', 'A spill directory is required');
  }
  const directory = path.resolve(dir);
  fs.mkdirSync(directory, { recursive: true });
  const fileName = name == null || name === '' ? spillName(directory, Date.now()) : String(name);
  assertSafeSpillName(fileName);
  const target = path.join(directory, fileName);
  if (path.dirname(target) !== directory || !isPathInside(directory, target)) {
    throw new RunnerError('EINVAL', 'Spill path escapes its directory', { details: { name: fileName } });
  }
  const part = `${target}.part`;

  // `wx` refuses a pre-planted symlink or file at the part path, so a spill
  // can never be redirected outside `directory`.
  let fd = fs.openSync(part, 'wx', 0o600);
  let bytes = 0;
  let finished = false;

  return {
    path: target,
    get bytes() {
      return bytes;
    },
    write(chunk) {
      if (finished) throw new RunnerError('EINVAL', 'Spill sink is already finished');
      const buffer = asBuffer(chunk);
      if (!buffer.length) return;
      let written = 0;
      while (written < buffer.length) {
        written += fs.writeSync(fd, buffer, written, buffer.length - written);
      }
      bytes += buffer.length;
    },
    async finish() {
      if (finished) return target;
      try {
        fs.closeSync(fd);
        fd = null;
        try {
          await fs.promises.rename(part, target);
        } catch (error) {
          if (error.code !== 'EEXIST' && error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
          // Windows cannot rename onto an existing entry; replace it inside
          // the already-validated directory.
          await fs.promises.rm(target, { force: true });
          await fs.promises.rename(part, target);
        }
      } catch (error) {
        try {
          if (fd != null) fs.closeSync(fd);
        } catch { /* already closed */ }
        try {
          await fs.promises.rm(part, { force: true });
        } catch (cleanupError) {
          logger?.warn?.(`Failed to remove spill part ${part}: ${cleanupError.message}`);
        }
        throw new RunnerError('EINTERNAL', `Failed to finalize spill file: ${error.message}`, {
          details: { path: target },
        });
      }
      finished = true;
      return target;
    },
  };
}

/** SHA-256 of a Buffer (or string), lowercase hex. */
export async function sha256Buffer(buffer) {
  return createHash('sha256').update(asBuffer(buffer)).digest('hex');
}

/** SHA-256 of a file, streamed so large files are never fully buffered. */
export async function sha256File(filePath) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Read a byte range from a path-guarded file.
 *
 * `limit` is clamped to [1, 1 MiB] and `offset` to >= 0. Binary chunks are
 * base64 encoded; text chunks are trimmed to a UTF-8 boundary except when the
 * read already reached end of file. `sha256` covers the returned data.
 */
export async function readFileRange(filePath, { offset = 0, limit = DEFAULT_READ_LIMIT, allowedRoots } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new RunnerError('EINVAL', 'A file path is required');
  }
  const roots = Array.isArray(allowedRoots) ? allowedRoots : [];
  if (!roots.length) {
    throw new RunnerError('EACCES', 'No allowed roots are configured', {
      hint: 'Add the root in Settings',
    });
  }
  // Canonicalize roots once: on Windows os.tmpdir() may be a short (8.3)
  // path while realpath returns the long form.
  const canonicalRoots = roots.map((root) => {
    try {
      return canonicalPath(expandPath(root));
    } catch {
      return path.resolve(root);
    }
  });

  let real;
  try {
    real = canonicalPath(expandPath(filePath));
  } catch (error) {
    throw new RunnerError('EINVAL', `Invalid path: ${error.message}`);
  }
  // Containment is checked on the resolved path so links cannot escape.
  guardPath(canonicalRoots, real);

  let stat;
  try {
    stat = await fs.promises.stat(real);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new RunnerError('ENOENT', 'File does not exist', { details: { path: real } });
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new RunnerError('EACCES', 'Permission denied', { details: { path: real } });
    }
    throw new RunnerError('EINTERNAL', `Cannot stat file: ${error.message}`);
  }
  if (stat.isDirectory()) {
    throw new RunnerError('EINVAL', 'Path is a folder', { details: { path: real } });
  }

  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const requested = Number(limit);
  const cap = Math.min(
    MAX_READ_LIMIT,
    Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_READ_LIMIT),
  );
  const want = Math.max(0, Math.min(cap, stat.size - start));

  let raw = Buffer.alloc(0);
  if (want > 0) {
    const handle = await fs.promises.open(real, 'r');
    try {
      raw = Buffer.alloc(want);
      const { bytesRead } = await handle.read(raw, 0, want, start);
      raw = raw.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  const reachedEof = start + raw.length >= stat.size;
  const binary = classifyBinary(raw);
  const kept = binary || reachedEof ? raw.length : utf8SafeLength(raw);
  const data = raw.subarray(0, kept);
  const nextOffset = start + kept;
  return {
    offset: start,
    next_offset: nextOffset,
    eof: nextOffset >= stat.size,
    size: stat.size,
    encoding: binary ? 'base64' : 'utf8',
    binary,
    data: binary ? data.toString('base64') : data.toString('utf8'),
    sha256: await sha256Buffer(data),
  };
}
