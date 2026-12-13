import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  classifyBinary,
  createSpillSink,
  headOf,
  readFileRange,
  selectEncoding,
  sha256Buffer,
  sha256File,
  spillName,
  truncateText,
} from '../src/runner/output.js';
import { TransferManager } from '../src/runner/transfer.js';
import { canonicalPath } from '../src/util/paths.js';

function tempDir(t, prefix = 'runner-output-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort */ }
  });
  return dir;
}

function hash(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function rejectsWith(promise, code) {
  return assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

describe('truncateText', () => {
  it('never splits a multibyte character', () => {
    const text = 'a\u00e9\u4e16'; // 1 + 2 + 3 bytes
    const result = truncateText(text, 4);
    assert.equal(result.text, 'a\u00e9');
    assert.equal(Buffer.byteLength(result.text, 'utf8'), 3);
    assert.equal(result.bytes_kept, 3);
    assert.equal(result.bytes_total, 6);
    assert.equal(result.truncated, true);
    assert.equal(result.text.includes('\ufffd'), false);
  });

  it('is a no-op at exactly the byte cap', () => {
    const result = truncateText('abc', 3);
    assert.equal(result.text, 'abc');
    assert.equal(result.truncated, false);
    assert.equal(result.bytes_kept, 3);
    assert.equal(result.bytes_total, 3);
  });

  it('is a no-op under the cap and counts bytes not chars', () => {
    const result = truncateText('h\u00e9', 10);
    assert.equal(result.text, 'h\u00e9');
    assert.equal(result.truncated, false);
    assert.equal(result.bytes_total, 3);
    assert.equal(result.bytes_kept, 3);
  });

  it('headOf returns a boundary-safe prefix', () => {
    const head = headOf('\u4e16\u754c', 4);
    assert.equal(head, '\u4e16');
    assert.equal(Buffer.byteLength(head, 'utf8'), 3);
  });
});

describe('binary detection and encoding', () => {
  it('treats UTF-8 text as text', () => {
    const buffer = Buffer.from('hello\nworld \u00e9\u4e16\n', 'utf8');
    assert.equal(classifyBinary(buffer), false);
    assert.deepEqual(selectEncoding(buffer), { encoding: 'utf8', binary: false });
  });

  it('flags a NUL byte and base64 round-trips', () => {
    const buffer = Buffer.from([0x61, 0x00, 0x62, 0xff]);
    assert.equal(classifyBinary(buffer), true);
    const selected = selectEncoding(buffer);
    assert.equal(selected.encoding, 'base64');
    assert.equal(selected.binary, true);
    const roundTrip = Buffer.from(Buffer.from(buffer).toString('base64'), 'base64');
    assert.deepEqual(roundTrip, buffer);
  });

  it('flags dense control bytes without a NUL', () => {
    assert.equal(classifyBinary(Buffer.alloc(100, 0x01)), true);
    assert.equal(classifyBinary(Buffer.from([1, 2, 3, 0x41, 0x42])), true);
  });

  it('honours text:false', () => {
    assert.deepEqual(selectEncoding(Buffer.from('text'), { text: false }), {
      encoding: 'base64',
      binary: false,
    });
  });
});

describe('readFileRange', () => {
  it('reads a range and reports eof correctly', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'range.txt');
    fs.writeFileSync(file, '0123456789');

    const first = await readFileRange(file, { offset: 2, limit: 4, allowedRoots: [root] });
    assert.deepEqual(
      {
        offset: first.offset,
        next_offset: first.next_offset,
        eof: first.eof,
        size: first.size,
        encoding: first.encoding,
        binary: first.binary,
        data: first.data,
      },
      { offset: 2, next_offset: 6, eof: false, size: 10, encoding: 'utf8', binary: false, data: '2345' },
    );
    assert.equal(first.sha256, hash(Buffer.from('2345')));

    const last = await readFileRange(file, { offset: 8, allowedRoots: [root] });
    assert.equal(last.data, '89');
    assert.equal(last.next_offset, 10);
    assert.equal(last.eof, true);
  });

  it('returns an empty chunk for an offset beyond size', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'short.txt');
    fs.writeFileSync(file, 'abc');
    const result = await readFileRange(file, { offset: 100, allowedRoots: [root] });
    assert.equal(result.data, '');
    assert.equal(result.offset, 100);
    assert.equal(result.next_offset, 100);
    assert.equal(result.eof, true);
    assert.equal(result.size, 3);
  });

  it('rejects a path outside the allowed roots', async (t) => {
    const root = tempDir(t);
    const outside = tempDir(t, 'runner-output-outside-');
    const file = path.join(outside, 'secret.txt');
    fs.writeFileSync(file, 'secret');
    await rejectsWith(readFileRange(file, { allowedRoots: [root] }), 'EACCES');
  });

  it('rejects when no roots are configured', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'file.txt');
    fs.writeFileSync(file, 'x');
    await rejectsWith(readFileRange(file, {}), 'EACCES');
  });

  it('clamps the limit to [1, 1 MiB]', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'limit.txt');
    fs.writeFileSync(file, 'abcdef');

    const zero = await readFileRange(file, { limit: 0, allowedRoots: [root] });
    assert.equal(zero.data, 'a');
    assert.equal(zero.next_offset, 1);

    const negative = await readFileRange(file, { limit: -10, allowedRoots: [root] });
    assert.equal(negative.data, 'a');
  });

  it('clamps the limit to 1 MiB', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'big.txt');
    const content = Buffer.alloc(1_100_000, 0x41);
    fs.writeFileSync(file, content);
    const result = await readFileRange(file, { offset: 0, limit: 5 * 1024 * 1024, allowedRoots: [root] });
    assert.equal(Buffer.byteLength(result.data, 'utf8'), 1024 * 1024);
    assert.equal(result.next_offset, 1024 * 1024);
    assert.equal(result.eof, false);
  });

  it('returns base64 for binary data', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'binary.bin');
    const content = Buffer.from([0x00, 0x01, 0xfe, 0xff]);
    fs.writeFileSync(file, content);
    const result = await readFileRange(file, { allowedRoots: [root] });
    assert.equal(result.binary, true);
    assert.equal(result.encoding, 'base64');
    assert.deepEqual(Buffer.from(result.data, 'base64'), content);
    assert.equal(result.eof, true);
  });

  it('reports ENOENT for a missing file', async (t) => {
    const root = tempDir(t);
    await rejectsWith(
      readFileRange(path.join(root, 'missing.txt'), { allowedRoots: [root] }),
      'ENOENT',
    );
  });

  it('hashes files and buffers identically', async (t) => {
    const root = tempDir(t);
    const file = path.join(root, 'hash.txt');
    fs.writeFileSync(file, 'hash me');
    assert.equal(await sha256File(file), hash(Buffer.from('hash me')));
    assert.equal(await sha256Buffer(Buffer.from('hash me')), hash(Buffer.from('hash me')));
  });
});

describe('spill sink', () => {
  it('writes overflow atomically and renames on finish', async (t) => {
    const dir = tempDir(t);
    const name = spillName(dir, 'exec-1');
    assert.equal(name, path.basename(name));
    const sink = createSpillSink({ dir, name });
    assert.equal(sink.path, path.join(dir, name));
    assert.equal(fs.existsSync(sink.path), false);
    assert.equal(fs.existsSync(`${sink.path}.part`), true);

    sink.write(Buffer.from('hello '));
    sink.write(Buffer.from('world'));
    assert.equal(sink.bytes, 11);
    assert.equal(fs.existsSync(sink.path), false);

    const finished = await sink.finish();
    assert.equal(finished, sink.path);
    assert.equal(fs.readFileSync(sink.path, 'utf8'), 'hello world');
    assert.equal(fs.existsSync(`${sink.path}.part`), false);
  });

  it('generates traversal-safe names', (t) => {
    const dir = tempDir(t);
    const name = spillName(dir, '../../evil');
    assert.equal(/[\\/]/.test(name), false);
    assert.equal(name.includes('..'), false);
    assert.ok(!path.isAbsolute(name));
    assert.equal(path.dirname(path.join(dir, name)), dir);
  });

  it('refuses a traversal name for a sink', (t) => {
    const dir = tempDir(t);
    for (const name of ['../evil.txt', '..\\evil.txt', '.', '..']) {
      assert.throws(
        () => createSpillSink({ dir, name }),
        (error) => error.code === 'EINVAL',
        `expected ${JSON.stringify(name)} to be rejected`,
      );
    }
  });
});

describe('TransferManager', () => {
  function setup(t) {
    const base = tempDir(t, 'runner-transfer-');
    const root = path.join(base, 'root');
    const tmp = path.join(base, 'tmp');
    fs.mkdirSync(root, { recursive: true });
    const manager = new TransferManager({ allowedRoots: [root], tmpDir: tmp });
    t.after(async () => {
      await manager.shutdown();
    });
    return { base, root, tmp, manager };
  }

  it('puts a file with a verified sha256', async (t) => {
    const { root, manager } = setup(t);
    const data = Buffer.from('hello transfer \u00e9\n', 'utf8');
    const target = path.join(root, 'out.bin');
    const expected = hash(data);

    const begin = await manager.putBegin({ path: target, size: data.length, sha256: expected, mode: 0o600 });
    assert.equal(begin.offset, 0);
    assert.equal(begin.chunk_max, 1024 * 1024);

    const chunk = await manager.putChunk(begin.transfer_id, {
      offset: 0,
      data: data.toString('base64'),
    });
    assert.equal(chunk.offset, data.length);
    assert.equal(chunk.bytes, data.length);
    assert.equal(chunk.sha256, expected);
    assert.equal(fs.existsSync(target), false, 'partial must not land at the final path');

    const done = await manager.putFinish(begin.transfer_id);
    assert.equal(path.basename(done.path), 'out.bin');
    assert.equal(path.dirname(done.path), canonicalPath(root));
    assert.equal(done.bytes, data.length);
    assert.equal(done.sha256, expected);
    assert.equal(done.verified, true);
    assert.deepEqual(fs.readFileSync(done.path), data);
  });

  it('rejects a wrong sha256 and leaves the target untouched', async (t) => {
    const { root, manager } = setup(t);
    const target = path.join(root, 'existing.txt');
    fs.writeFileSync(target, 'original');
    const data = Buffer.from('replacement');
    const begin = await manager.putBegin({
      path: target,
      size: data.length,
      sha256: '0'.repeat(64),
      overwrite: true,
    });
    await manager.putChunk(begin.transfer_id, { offset: 0, data: data.toString('base64') });
    await rejectsWith(manager.putFinish(begin.transfer_id), 'EINVAL');
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  });

  it('resumes from an existing partial', async (t) => {
    const { root, manager } = setup(t);
    const target = path.join(root, 'resume.bin');
    const data = Buffer.from('0123456789abcdef');
    const expected = hash(data);
    const firstHalf = data.subarray(0, 8);
    const secondHalf = data.subarray(8);

    const first = await manager.putBegin({ path: target, size: data.length, sha256: expected });
    await manager.putChunk(first.transfer_id, {
      offset: 0,
      data: firstHalf.toString('base64'),
    });

    const resumed = await manager.putBegin({ path: target, size: data.length, sha256: expected });
    assert.equal(resumed.transfer_id, first.transfer_id);
    assert.equal(resumed.offset, firstHalf.length);

    await manager.putChunk(resumed.transfer_id, {
      offset: resumed.offset,
      data: secondHalf.toString('base64'),
    });
    const done = await manager.putFinish(resumed.transfer_id);
    assert.deepEqual(fs.readFileSync(done.path), data);
    assert.equal(done.sha256, expected);
  });

  it('rejects a non-contiguous chunk', async (t) => {
    const { root, manager } = setup(t);
    const begin = await manager.putBegin({ path: path.join(root, 'gap.bin'), size: 10 });
    await assert.rejects(
      manager.putChunk(begin.transfer_id, { offset: 5, data: Buffer.from('abc').toString('base64') }),
      (error) => {
        assert.equal(error.code, 'ECONFLICT');
        assert.equal(error.details.expected, 0);
        return true;
      },
    );
    await manager.putAbort(begin.transfer_id);
  });

  it('resumes from a partial left on disk by a previous manager', async (t) => {
    const base = tempDir(t, 'runner-transfer-');
    const root = path.join(base, 'root');
    const tmp = path.join(base, 'tmp');
    fs.mkdirSync(root, { recursive: true });
    const firstManager = new TransferManager({ allowedRoots: [root], tmpDir: tmp });
    t.after(() => firstManager.shutdown());
    const secondManager = new TransferManager({ allowedRoots: [root], tmpDir: tmp });
    t.after(() => secondManager.shutdown());

    const target = path.join(root, 'crash.bin');
    const data = Buffer.from('durable across restarts');
    const expected = hash(data);
    const half = 8;

    const first = await firstManager.putBegin({ path: target, size: data.length, sha256: expected });
    await firstManager.putChunk(first.transfer_id, {
      offset: 0,
      data: data.subarray(0, half).toString('base64'),
    });

    const resumed = await secondManager.putBegin({ path: target, size: data.length, sha256: expected });
    assert.equal(resumed.transfer_id, first.transfer_id);
    assert.equal(resumed.offset, half);
    await secondManager.putChunk(resumed.transfer_id, {
      offset: resumed.offset,
      data: data.subarray(half).toString('base64'),
    });
    const done = await secondManager.putFinish(resumed.transfer_id);
    assert.deepEqual(fs.readFileSync(done.path), data);
    assert.equal(done.sha256, expected);
    await firstManager.putAbort(first.transfer_id);
  });

  it('aborts without publishing a partial file', async (t) => {
    const { root, tmp, manager } = setup(t);
    const target = path.join(root, 'aborted.bin');
    const begin = await manager.putBegin({ path: target, size: 10 });
    await manager.putChunk(begin.transfer_id, { offset: 0, data: Buffer.from('abc').toString('base64') });
    assert.deepEqual(await manager.putAbort(begin.transfer_id), {
      transfer_id: begin.transfer_id,
      aborted: true,
    });
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(tmp, `transfer-${begin.transfer_id}.part`)), false);
  });

  it('expires an idle transfer with ETIMEOUT', async (t) => {
    const { root, manager } = setup(t);
    const begin = await manager.putBegin({ path: path.join(root, 'idle.bin'), size: 10 });
    const record = manager.transfers.get(begin.transfer_id);
    record.touchedAt = Date.now() - 11 * 60 * 1000;
    await rejectsWith(
      manager.putChunk(begin.transfer_id, { offset: 0, data: Buffer.from('abc').toString('base64') }),
      'ETIMEOUT',
    );
    assert.equal(manager.transfers.has(begin.transfer_id), false);
  });

  it('rejects chunks larger than the configured maximum', async (t) => {
    const base = tempDir(t, 'runner-transfer-');
    const root = path.join(base, 'root');
    fs.mkdirSync(root, { recursive: true });
    const manager = new TransferManager({ allowedRoots: [root], tmpDir: path.join(base, 'tmp'), maxChunkBytes: 4 });
    t.after(() => manager.shutdown());
    const begin = await manager.putBegin({ path: path.join(root, 'max.bin'), size: 10 });
    await rejectsWith(
      manager.putChunk(begin.transfer_id, { offset: 0, data: Buffer.alloc(5, 0x41).toString('base64') }),
      'ETOOBIG',
    );
    await manager.putAbort(begin.transfer_id);
  });

  it('refuses to overwrite unless asked, then overwrites', async (t) => {
    const { root, manager } = setup(t);
    const target = path.join(root, 'overwrite.txt');
    fs.writeFileSync(target, 'original');
    const data = Buffer.from('new content');
    const expected = hash(data);

    const begin = await manager.putBegin({ path: target, size: data.length, sha256: expected });
    await manager.putChunk(begin.transfer_id, { offset: 0, data: data.toString('base64') });
    await rejectsWith(manager.putFinish(begin.transfer_id), 'ECONFLICT');
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');

    const retry = await manager.putBegin({
      path: target,
      size: data.length,
      sha256: expected,
      overwrite: true,
    });
    assert.equal(retry.offset, data.length);
    const done = await manager.putFinish(retry.transfer_id);
    assert.equal(fs.readFileSync(done.path, 'utf8'), 'new content');
    assert.equal(done.sha256, expected);
  });

  it('gets file ranges by offset without loading the whole file', async (t) => {
    const { root, manager } = setup(t);
    const target = path.join(root, 'get.txt');
    const content = Buffer.from('abcdefghij');
    fs.writeFileSync(target, content);

    const begin = await manager.getBegin({ path: target, offset: 0, limit: 4 });
    assert.equal(begin.size, content.length);
    assert.equal(begin.sha256, hash(content));
    assert.equal(begin.offset, 0);
    assert.equal(begin.chunk_max, 1024 * 1024);

    const first = await manager.getChunk(begin.transfer_id, { offset: 0, limit: 4 });
    assert.deepEqual(
      {
        offset: first.offset,
        next_offset: first.next_offset,
        eof: first.eof,
        encoding: first.encoding,
        data: first.data,
        bytes: first.bytes,
      },
      { offset: 0, next_offset: 4, eof: false, encoding: 'utf8', data: 'abcd', bytes: 4 },
    );
    assert.equal(first.sha256, hash(Buffer.from('abcd')));

    const rest = await manager.getChunk(begin.transfer_id, { offset: 4, limit: 1000 });
    assert.equal(rest.data, 'efghij');
    assert.equal(rest.next_offset, content.length);
    assert.equal(rest.eof, true);

    assert.deepEqual(await manager.getEnd(begin.transfer_id), {
      transfer_id: begin.transfer_id,
      ended: true,
    });
    assert.equal((await manager.getEnd(begin.transfer_id)).ended, false);
  });

  it('gets binary data as base64', async (t) => {
    const { root, manager } = setup(t);
    const target = path.join(root, 'bin.dat');
    const content = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    fs.writeFileSync(target, content);
    const begin = await manager.getBegin({ path: target });
    const chunk = await manager.getChunk(begin.transfer_id, { offset: 0, limit: 1024 });
    assert.equal(chunk.encoding, 'base64');
    assert.deepEqual(Buffer.from(chunk.data, 'base64'), content);
    assert.equal(chunk.eof, true);
    await manager.getEnd(begin.transfer_id);
  });

  it('builds a manifest with include and exclude globs', async (t) => {
    const { root, manager } = setup(t);
    fs.mkdirSync(path.join(root, 'sub'));
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'a.txt'), 'a');
    fs.writeFileSync(path.join(root, 'b.log'), 'b');
    fs.writeFileSync(path.join(root, 'sub', 'c.txt'), 'c');
    fs.writeFileSync(path.join(root, 'sub', 'skip.tmp'), 's');
    fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), 'x');

    const onlyTxt = await manager.manifest({ path: root, include: '**/*.txt' });
    assert.deepEqual(onlyTxt.entries.map((entry) => entry.path), ['a.txt', 'sub/c.txt']);
    for (const entry of onlyTxt.entries) {
      assert.equal(entry.type, 'file');
      assert.equal(typeof entry.size, 'number');
      assert.equal(typeof entry.mtime_ms, 'number');
    }

    const noModules = await manager.manifest({ path: root, exclude: 'node_modules' });
    assert.equal(noModules.entries.some((entry) => entry.path.startsWith('node_modules')), false);
    assert.ok(noModules.entries.some((entry) => entry.path === 'sub/skip.tmp'));
    assert.equal(noModules.entries.some((entry) => entry.type === 'directory' && entry.path === 'sub'), true);

    const mixed = await manager.manifest({
      path: root,
      include: ['**/*.txt', '**/*.log'],
      exclude: ['**/*.tmp', 'node_modules'],
    });
    assert.deepEqual(mixed.entries.map((entry) => entry.path), ['a.txt', 'b.log', 'sub/c.txt']);

    // Every path is relative and POSIX-style.
    for (const entry of mixed.entries) {
      assert.equal(path.isAbsolute(entry.path), false);
      assert.equal(entry.path.includes('\\'), false);
    }
  });

  it('rejects paths outside the allowed roots', async (t) => {
    const { base, root, manager } = setup(t);
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    const outsideFile = path.join(outside, 'file.txt');
    fs.writeFileSync(outsideFile, 'nope');

    await rejectsWith(manager.putBegin({ path: outsideFile, size: 0 }), 'EACCES');
    await rejectsWith(manager.getBegin({ path: outsideFile }), 'EACCES');
    await rejectsWith(manager.manifest({ path: outside }), 'EACCES');
    assert.equal(fs.existsSync(outsideFile), true);
    assert.ok(root);
  });

  it('caps concurrent transfers at 8', async (t) => {
    const { root, manager } = setup(t);
    const file = path.join(root, 'cap.txt');
    fs.writeFileSync(file, 'cap');
    const ids = [];
    for (let i = 0; i < 8; i += 1) {
      const begin = await manager.getBegin({ path: file });
      ids.push(begin.transfer_id);
    }
    await rejectsWith(manager.getBegin({ path: file }), 'ECONFLICT');
    for (const id of ids) await manager.getEnd(id);
  });
});
