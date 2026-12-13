/* Runner transfer engine: resumable, SHA-256 verified puts, ranged gets,
 * directory manifests, and idle/concurrency accounting.
 *
 * Durability rules:
 *  - a put is staged as `transfer-<id>.part` under the temp directory and is
 *    only renamed onto the validated target after the hash is verified;
 *  - the final component is never followed, and the resolved parent is
 *    re-checked against the allowed roots immediately before the rename;
 *  - gets resolve symlinks and re-check the root after resolution.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RunnerError } from './errors.js';
import { classifyBinary, sha256Buffer, sha256File } from './output.js';
import {
  assertInsideRoots,
  canonicalPath,
  expandPath,
  isPathInside,
  normalizeForCompare,
  PathGuardError,
} from '../util/paths.js';
import { ulid } from './ids.js';

const IDLE_MS = 10 * 60 * 1000;
const MAX_TRANSFERS = 8;
const MAX_MANIFEST_ENTRIES = 20_000;
const SWEEP_MS = 60 * 1000;
const IS_WINDOWS = process.platform === 'win32';

function guardRoot(roots, target) {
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

function fsFailure(error, what, details = null) {
  if (error instanceof RunnerError) return error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    return new RunnerError('ENOENT', `${what}: not found`, { details });
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return new RunnerError('EACCES', `${what}: permission denied`, { details });
  }
  if (error.code === 'EEXIST') {
    return new RunnerError('ECONFLICT', `${what}: already exists`, { details });
  }
  return new RunnerError('EINTERNAL', `${what}: ${error.message}`, { details });
}

function putTransferId(target, size, expected) {
  return createHash('sha256')
    .update(`put\0${normalizeForCompare(target)}\0${size}\0${expected ?? ''}`)
    .digest('hex')
    .slice(0, 32);
}

async function hashFileInto(hash, filePath) {
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
}

/** Longest UTF-8 code-point boundary prefix of a buffer. */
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
  return 1 + continuations >= needed ? buffer.length : index - 1;
}

function globToRegExp(glob) {
  const value = String(glob ?? '').trim().replace(/\\/g, '/');
  if (!value) return null;
  let source = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === '*') {
      if (value[i + 1] === '*') {
        i += 1;
        if (value[i + 1] === '/') {
          i += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if ('\\^$+?.()|{}[]'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

function compilePatterns(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  const compiled = [];
  for (const item of list) {
    const pattern = String(item ?? '').trim().replace(/\\/g, '/');
    if (!pattern) continue;
    const re = globToRegExp(pattern);
    if (re) compiled.push({ re, baseOnly: !pattern.includes('/') });
  }
  return compiled;
}

function matchesAny(compiled, relative) {
  if (!compiled.length) return false;
  const base = relative.split('/').pop();
  return compiled.some(({ re, baseOnly }) => re.test(relative) || (baseOnly && re.test(base)));
}

export class TransferManager {
  constructor({ allowedRoots, tmpDir, logger = null, maxChunkBytes = 1024 * 1024 } = {}) {
    this.allowedRoots = (Array.isArray(allowedRoots)
      ? allowedRoots.filter((root) => typeof root === 'string' && root.trim())
      : []
    ).map((root) => {
      try {
        return canonicalPath(expandPath(root));
      } catch {
        return path.resolve(root);
      }
    });
    this.tmpDir = path.resolve(String(tmpDir || path.join(process.cwd(), '.runner-transfer')));
    this.logger = logger || null;
    const max = Number(maxChunkBytes);
    this.maxChunkBytes = Number.isFinite(max) && max > 0
      ? Math.min(1024 * 1024, Math.max(1, Math.floor(max)))
      : 1024 * 1024;
    this.transfers = new Map();
    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch (error) {
        this.logger?.warn?.(`Transfer sweep failed: ${error.message}`);
      }
    }, SWEEP_MS);
    this.timer.unref?.();
  }

  /** Drop transfers idle for more than 10 minutes. */
  sweep(now = Date.now()) {
    for (const rec of [...this.transfers.values()]) {
      if (now - rec.touchedAt > IDLE_MS) {
        this.#discard(rec).catch((error) => {
          this.logger?.warn?.(`Failed to expire transfer ${rec.id}: ${error.message}`);
        });
      }
    }
  }

  async putBegin({ path: targetInput, size, sha256: expected = null, mode = null, overwrite = false } = {}) {
    this.sweep();
    const bytesTotal = Number(size);
    if (!Number.isInteger(bytesTotal) || bytesTotal < 0) {
      throw new RunnerError('EINVAL', 'size must be a non-negative integer', { details: { size } });
    }
    let expectedHex = null;
    if (expected != null) {
      if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/i.test(expected.trim())) {
        throw new RunnerError('EINVAL', 'sha256 must be a 64-character hex digest');
      }
      expectedHex = expected.trim().toLowerCase();
    }

    const target = await this.#resolveWriteTarget(targetInput);
    let existing = null;
    try {
      existing = await fs.promises.lstat(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw fsFailure(error, 'Cannot inspect target', { path: target });
    }
    if (existing?.isDirectory()) {
      throw new RunnerError('EINVAL', 'Target is a folder', { details: { path: target } });
    }

    const id = putTransferId(target, bytesTotal, expectedHex);
    const current = this.transfers.get(id);
    if (current) {
      if (current.kind !== 'put' || current.target !== target) {
        throw new RunnerError('ECONFLICT', 'Transfer id collision', { details: { transfer_id: id } });
      }
      current.touchedAt = Date.now();
      current.overwrite = Boolean(overwrite) || current.overwrite;
      if (mode != null) current.mode = Number(mode) & 0o777;
      return { transfer_id: id, offset: current.offset, chunk_max: this.maxChunkBytes };
    }

    this.#assertCapacity();
    const stage = this.#stagePath(id);
    const hash = createHash('sha256');
    let offset = 0;
    let part = null;
    try {
      part = await fs.promises.stat(stage);
    } catch (error) {
      if (error.code !== 'ENOENT') throw fsFailure(error, 'Cannot inspect partial transfer');
    }
    if (part) {
      if (part.size <= bytesTotal) {
        offset = part.size;
        await hashFileInto(hash, stage);
      } else {
        await fs.promises.rm(stage, { force: true });
      }
    }

    const rec = {
      id,
      kind: 'put',
      target,
      stage,
      offset,
      size: bytesTotal,
      expected: expectedHex,
      mode: mode == null ? null : Number(mode) & 0o777,
      overwrite: Boolean(overwrite),
      hash,
      digest: null,
      touchedAt: Date.now(),
    };
    this.transfers.set(id, rec);
    return { transfer_id: id, offset, chunk_max: this.maxChunkBytes };
  }

  async putChunk(id, { offset, data, encoding = 'base64' } = {}) {
    const rec = this.#get(id, 'put');
    this.#assertFresh(rec);
    const start = Number(offset);
    if (!Number.isInteger(start) || start < 0) {
      throw new RunnerError('EINVAL', 'offset must be a non-negative integer', { details: { offset } });
    }
    if (start !== rec.offset) {
      throw new RunnerError('ECONFLICT', 'Chunk offset is not contiguous', {
        details: { expected: rec.offset, received: start },
      });
    }
    if (typeof data !== 'string') {
      throw new RunnerError('EINVAL', 'data must be a string');
    }

    let buffer;
    if (encoding === 'base64') {
      const cleaned = data.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
        throw new RunnerError('EINVAL', 'data is not valid base64');
      }
      buffer = Buffer.from(cleaned, 'base64');
    } else if (encoding === 'utf8' || encoding === 'text') {
      buffer = Buffer.from(data, 'utf8');
    } else {
      throw new RunnerError('EINVAL', `Unsupported encoding: ${encoding}`, { details: { encoding } });
    }

    if (buffer.length > this.maxChunkBytes) {
      throw new RunnerError('ETOOBIG', `Chunk exceeds ${this.maxChunkBytes} bytes`, {
        details: { max: this.maxChunkBytes, bytes: buffer.length },
      });
    }
    if (rec.offset + buffer.length > rec.size) {
      throw new RunnerError('EINVAL', 'Chunk exceeds the declared size', {
        details: { size: rec.size, offset: rec.offset, bytes: buffer.length },
      });
    }

    try {
      await fs.promises.appendFile(rec.stage, buffer);
    } catch (error) {
      throw fsFailure(error, 'Cannot write transfer chunk', { path: rec.stage });
    }
    rec.hash.update(buffer);
    rec.offset += buffer.length;
    rec.touchedAt = Date.now();
    return {
      offset: rec.offset,
      bytes: buffer.length,
      sha256: rec.hash.copy().digest('hex'),
    };
  }

  async putFinish(id) {
    const rec = this.#get(id, 'put');
    this.#assertFresh(rec);
    if (rec.offset !== rec.size) {
      throw new RunnerError('EINVAL', 'Transfer is incomplete', {
        details: { expected: rec.size, received: rec.offset },
      });
    }

    const digest = rec.digest ?? rec.hash.copy().digest('hex');
    rec.digest = digest;
    if (rec.expected && digest !== rec.expected) {
      await this.#discard(rec);
      throw new RunnerError('EINVAL', 'SHA-256 mismatch', {
        details: { expected: rec.expected, actual: digest, path: rec.target },
      });
    }

    let existing = null;
    try {
      existing = await fs.promises.lstat(rec.target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw fsFailure(error, 'Cannot inspect target', { path: rec.target });
    }
    if (existing) {
      if (existing.isDirectory()) {
        throw new RunnerError('ECONFLICT', 'Target is a folder', { details: { path: rec.target } });
      }
      if (!rec.overwrite) {
        // Keep the partial so the caller can re-run putBegin with overwrite.
        throw new RunnerError('ECONFLICT', 'Target already exists', {
          hint: 'Pass overwrite:true to replace it',
          details: { path: rec.target },
        });
      }
    }

    // Re-resolve the parent and target immediately before committing; the
    // final component is not followed, so a swapped symlink is replaced.
    let finalTarget;
    try {
      const parent = canonicalPath(path.dirname(rec.target));
      guardRoot(this.allowedRoots, parent);
      finalTarget = path.join(parent, path.basename(rec.target));
      guardRoot(this.allowedRoots, finalTarget);
    } catch (error) {
      throw fsFailure(error, 'Cannot re-validate transfer target');
    }

    if (rec.mode != null) {
      try {
        await fs.promises.chmod(rec.stage, rec.mode);
      } catch (error) {
        throw fsFailure(error, 'Cannot set file mode', { path: finalTarget });
      }
    }

    try {
      if (IS_WINDOWS && rec.overwrite && existing) {
        await fs.promises.rm(finalTarget, { force: true });
      }
      await fs.promises.rename(rec.stage, finalTarget);
    } catch (error) {
      if (rec.overwrite && ['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) {
        try {
          await fs.promises.rm(finalTarget, { force: true });
          await fs.promises.rename(rec.stage, finalTarget);
        } catch (retryError) {
          throw fsFailure(retryError, 'Cannot finalize transfer', { path: finalTarget });
        }
      } else if (!rec.overwrite && (error.code === 'EEXIST' || error.code === 'EPERM' || error.code === 'EACCES')) {
        throw new RunnerError('ECONFLICT', 'Target already exists', {
          hint: 'Pass overwrite:true to replace it',
          details: { path: finalTarget },
        });
      } else {
        throw fsFailure(error, 'Cannot finalize transfer', { path: finalTarget });
      }
    }

    this.transfers.delete(rec.id);
    return {
      path: finalTarget,
      bytes: rec.offset,
      sha256: digest,
      verified: Boolean(rec.expected),
    };
  }

  async putAbort(id) {
    const rec = this.transfers.get(String(id ?? ''));
    if (!rec || rec.kind !== 'put') return { transfer_id: String(id ?? ''), aborted: false };
    await this.#discard(rec);
    return { transfer_id: rec.id, aborted: true };
  }

  async getBegin({ path: targetInput, offset = 0, limit = this.maxChunkBytes } = {}) {
    this.sweep();
    const { real, stat } = await this.#resolveExisting(targetInput);
    if (!stat.isFile()) {
      throw new RunnerError('EINVAL', 'Path is not a file', { details: { path: real } });
    }
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const requested = Number(limit);
    const cap = Math.min(
      this.maxChunkBytes,
      Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : this.maxChunkBytes),
    );
    this.#assertCapacity();
    let id = ulid();
    while (this.transfers.has(id)) id = ulid();
    const sha256 = await sha256File(real);
    this.transfers.set(id, {
      id,
      kind: 'get',
      file: real,
      size: stat.size,
      sha256,
      limit: cap,
      offset: start,
      touchedAt: Date.now(),
    });
    return {
      transfer_id: id,
      path: real,
      size: stat.size,
      sha256,
      offset: start,
      chunk_max: this.maxChunkBytes,
    };
  }

  async getChunk(id, { offset, limit } = {}) {
    const rec = this.#get(id, 'get');
    this.#assertFresh(rec);
    const start = offset == null ? rec.offset : Number(offset);
    if (!Number.isInteger(start) || start < 0) {
      throw new RunnerError('EINVAL', 'offset must be a non-negative integer', { details: { offset } });
    }
    const capRequested = Number(limit);
    const cap = Math.min(
      this.maxChunkBytes,
      Math.max(1, Number.isFinite(capRequested) ? Math.floor(capRequested) : rec.limit),
    );
    const want = Math.max(0, Math.min(cap, rec.size - start));

    let raw = Buffer.alloc(0);
    if (want > 0) {
      let handle;
      try {
        handle = await fs.promises.open(rec.file, 'r');
        raw = Buffer.alloc(want);
        const { bytesRead } = await handle.read(raw, 0, want, start);
        raw = raw.subarray(0, bytesRead);
      } catch (error) {
        throw fsFailure(error, 'Cannot read transfer source', { path: rec.file });
      } finally {
        await handle?.close().catch(() => {});
      }
    }

    const reachedEof = start + raw.length >= rec.size;
    const binary = classifyBinary(raw);
    const kept = binary || reachedEof ? raw.length : utf8SafeLength(raw);
    const data = raw.subarray(0, kept);
    const next = start + kept;
    rec.offset = next;
    rec.touchedAt = Date.now();
    return {
      offset: start,
      next_offset: next,
      eof: next >= rec.size,
      encoding: binary ? 'base64' : 'utf8',
      data: binary ? data.toString('base64') : data.toString('utf8'),
      bytes: kept,
      sha256: await sha256Buffer(data),
    };
  }

  async getEnd(id) {
    const rec = this.transfers.get(String(id ?? ''));
    if (!rec || rec.kind !== 'get') return { transfer_id: String(id ?? ''), ended: false };
    this.transfers.delete(rec.id);
    return { transfer_id: rec.id, ended: true };
  }

  async manifest({ path: targetInput, include = null, exclude = null } = {}) {
    const { real, stat } = await this.#resolveExisting(targetInput);
    if (!stat.isDirectory()) {
      throw new RunnerError('EINVAL', 'Path is not a folder', { details: { path: real } });
    }
    const root = canonicalPath(real);
    guardRoot(this.allowedRoots, root);
    const includes = compilePatterns(include);
    const excludes = compilePatterns(exclude);
    const entries = [];
    let truncated = false;

    const walk = async (dir, relBase) => {
      let dirents;
      try {
        dirents = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') return;
        throw fsFailure(error, 'Cannot list directory', { path: dir });
      }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const dirent of dirents) {
        if (entries.length >= MAX_MANIFEST_ENTRIES) {
          truncated = true;
          return;
        }
        const full = path.join(dir, dirent.name);
        const relative = relBase ? `${relBase}/${dirent.name}` : dirent.name;
        if (matchesAny(excludes, relative)) continue;

        let type = 'other';
        let isDir = false;
        if (dirent.isSymbolicLink()) {
          type = 'link';
          let resolved;
          try {
            resolved = canonicalPath(full);
          } catch {
            continue;
          }
          if (!isPathInside(root, resolved)) continue;
        } else if (dirent.isDirectory()) {
          type = 'directory';
          isDir = true;
        } else if (dirent.isFile()) {
          type = 'file';
        }

        let entryStat = null;
        try {
          entryStat = await fs.promises.lstat(full);
        } catch {
          continue;
        }

        if (!includes.length || matchesAny(includes, relative)) {
          entries.push({
            path: relative,
            type,
            size: Number(entryStat.size),
            mtime_ms: Math.round(entryStat.mtimeMs),
          });
        }
        if (isDir) await walk(full, relative);
      }
    };

    await walk(root, '');
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { root, entries, truncated, count: entries.length };
  }

  async shutdown() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const pending = [...this.transfers.values()];
    this.transfers.clear();
    for (const rec of pending) {
      if (!rec.stage) continue;
      try {
        await fs.promises.rm(rec.stage, { force: true });
      } catch (error) {
        this.logger?.warn?.(`Failed to remove transfer part ${rec.stage}: ${error.message}`);
      }
    }
  }

  #stagePath(id) {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    return path.join(this.tmpDir, `transfer-${id}.part`);
  }

  #assertCapacity() {
    if (this.transfers.size >= MAX_TRANSFERS) {
      throw new RunnerError('ECONFLICT', 'Too many concurrent transfers', {
        hint: 'Finish or abort an existing transfer',
        details: { max: MAX_TRANSFERS },
      });
    }
  }

  #assertFresh(rec) {
    if (Date.now() - rec.touchedAt > IDLE_MS) {
      this.#discard(rec).catch(() => {});
      throw new RunnerError('ETIMEOUT', 'Transfer expired due to inactivity', {
        details: { transfer_id: rec.id, idle_ms: IDLE_MS },
      });
    }
  }

  async #discard(rec) {
    this.transfers.delete(rec.id);
    if (!rec.stage) return;
    try {
      await fs.promises.rm(rec.stage, { force: true });
    } catch (error) {
      this.logger?.warn?.(`Failed to remove transfer part ${rec.stage}: ${error.message}`);
    }
  }

  #get(id, kind) {
    const key = String(id ?? '');
    const rec = this.transfers.get(key);
    if (!rec || rec.kind !== kind) {
      throw new RunnerError('ENOENT', 'Transfer not found', { details: { transfer_id: key } });
    }
    return rec;
  }

  async #resolveExisting(input) {
    const roots = this.allowedRoots;
    if (!roots.length) {
      throw new RunnerError('EACCES', 'No allowed roots are configured', {
        hint: 'Add the root in Settings',
      });
    }
    if (typeof input !== 'string' || !input.trim()) {
      throw new RunnerError('EINVAL', 'A path is required');
    }
    let real;
    try {
      real = canonicalPath(expandPath(input, roots[0]));
    } catch (error) {
      throw new RunnerError('EINVAL', `Invalid path: ${error.message}`);
    }
    // Symlinks are resolved first, then containment is checked on the result.
    guardRoot(roots, real);
    let stat;
    try {
      stat = await fs.promises.stat(real);
    } catch (error) {
      throw fsFailure(error, 'Cannot inspect path', { path: real });
    }
    return { real, stat };
  }

  async #resolveWriteTarget(input) {
    const roots = this.allowedRoots;
    if (!roots.length) {
      throw new RunnerError('EACCES', 'No allowed roots are configured', {
        hint: 'Add the root in Settings',
      });
    }
    if (typeof input !== 'string' || !input.trim()) {
      throw new RunnerError('EINVAL', 'A path is required');
    }
    let absolute;
    try {
      absolute = path.resolve(expandPath(input, roots[0]));
    } catch (error) {
      throw new RunnerError('EINVAL', `Invalid path: ${error.message}`);
    }
    const base = path.basename(absolute);
    if (!base) throw new RunnerError('EINVAL', 'Target must name a file');

    // Validate before mkdir so a rejected path cannot create directories
    // outside the sandbox.
    const parentBefore = canonicalPath(path.dirname(absolute));
    guardRoot(roots, parentBefore);
    guardRoot(roots, path.join(parentBefore, base));

    try {
      await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    } catch (error) {
      throw fsFailure(error, 'Cannot create parent folder', { path: path.dirname(absolute) });
    }

    const realParent = canonicalPath(path.dirname(absolute));
    guardRoot(roots, realParent);
    const target = path.join(realParent, base);
    guardRoot(roots, target);
    return target;
  }
}
