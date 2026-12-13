import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build, createZip, readZip, crc32 } from '../scripts/build-extension.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'extension');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-build-'));
}

test('zip: round-trips files and checksums', () => {
  const entries = [
    { name: 'b/two.txt', data: Buffer.from('two '.repeat(500)) },
    { name: 'a.txt', data: Buffer.from('one') },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ];
  const back = readZip(createZip(entries));
  assert.deepEqual(back.map((entry) => entry.name), ['a.txt', 'b/two.txt', 'empty.txt']);
  assert.equal(back[1].data.toString(), 'two '.repeat(500));
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('zip: output is deterministic and rejects unsafe names', () => {
  const entries = [{ name: 'x.txt', data: Buffer.from('same') }];
  assert.ok(createZip(entries).equals(createZip(entries)));
  for (const name of ['../evil', '/abs', 'a/../b', 'back\\slash']) {
    assert.throws(() => createZip([{ name, data: Buffer.from('x') }]), /unsafe archive entry/, name);
  }
});

test('zip: the system unzip tool accepts the archive', { skip: spawnSync('unzip', ['-v']).error ? 'unzip not installed' : false }, () => {
  const dir = tempDir();
  try {
    build({ target: 'firefox', source: SOURCE, out: dir });
    const result = spawnSync('unzip', ['-tq', path.join(dir, 'arbiter-extension.xpi')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build: firefox archive has manifest at the root and omits Chromium-only files', () => {
  const dir = tempDir();
  try {
    const [xpi] = build({ target: 'firefox', source: SOURCE, out: dir });
    const names = readZip(fs.readFileSync(xpi)).map((entry) => entry.name);
    assert.ok(names.includes('manifest.json'));
    assert.ok(names.includes('background.js'));
    assert.ok(names.includes('content/content.js'));
    for (const chromiumOnly of ['manifest.chromium.json', 'background.chromium.js', 'shims.js']) {
      assert.ok(!names.includes(chromiumOnly), `${chromiumOnly} must not ship in the Firefox build`);
    }
    const manifest = JSON.parse(readZip(fs.readFileSync(xpi)).find((entry) => entry.name === 'manifest.json').data);
    assert.equal(manifest.browser_specific_settings.gecko.id, 'arbiter@local.dev');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build: chromium build swaps in the chromium manifest and stays self-contained', () => {
  const dir = tempDir();
  try {
    const [unpacked, zip] = build({ target: 'chromium', source: SOURCE, out: dir });
    const manifest = JSON.parse(fs.readFileSync(path.join(unpacked, 'manifest.json'), 'utf8'));
    assert.equal(manifest.background.service_worker, 'background.chromium.js');
    assert.equal(manifest.browser_specific_settings, undefined);
    assert.ok(!fs.existsSync(path.join(unpacked, 'manifest.chromium.json')));
    for (const needed of ['background.js', 'background.chromium.js', 'shims.js']) {
      assert.ok(fs.existsSync(path.join(unpacked, needed)), `${needed} is staged`);
    }
    const names = readZip(fs.readFileSync(zip)).map((entry) => entry.name);
    assert.ok(names.includes('manifest.json') && names.includes('shims.js'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build: two builds of the same source are byte-identical', () => {
  const a = tempDir();
  const b = tempDir();
  try {
    build({ target: 'both', source: SOURCE, out: a });
    build({ target: 'both', source: SOURCE, out: b });
    for (const file of ['arbiter-extension.xpi', 'arbiter-chromium.zip']) {
      assert.ok(fs.readFileSync(path.join(a, file)).equals(fs.readFileSync(path.join(b, file))), file);
    }
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test('build: a manifest that references a missing file fails before writing anything', () => {
  const src = tempDir();
  const out = tempDir();
  try {
    fs.cpSync(SOURCE, src, { recursive: true });
    fs.rmSync(path.join(src, 'popup', 'popup.html'));
    assert.throws(() => build({ target: 'firefox', source: src, out }), /references missing files: .*popup\/popup\.html/);
    assert.equal(fs.existsSync(path.join(out, 'arbiter-extension.xpi')), false);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});
