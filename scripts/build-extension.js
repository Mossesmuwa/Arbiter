#!/usr/bin/env node
/**
 * Package the Arbiter browser extension on any platform (no dependencies).
 *
 *   node scripts/build-extension.js [--target firefox|chromium|both]
 *                                   [--source extension] [--out dist]
 *
 * Outputs (under --out, default ./dist):
 *   arbiter-extension.xpi   Firefox add-on, manifest.json at the archive root
 *   chromium/               unpacked Chromium build (Brave/Chrome/Edge)
 *   arbiter-chromium.zip    the same Chromium build, zipped
 *
 * Archives are deterministic: entries are sorted and carry a fixed timestamp,
 * so building the same source twice gives byte-identical files. Manifests are
 * validated and every file they reference must exist before anything is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Files that only the Chromium build uses; the Firefox archive leaves them out.
const CHROMIUM_ONLY = new Set(['manifest.chromium.json', 'background.chromium.js', 'shims.js']);

class BuildError extends Error {}

function fail(message) {
  throw new BuildError(message);
}

/* ------------------------------------------------------------------ */
/* ZIP writer                                                          */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// 2026-01-01 00:00:00 in MS-DOS date/time form.
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

/**
 * Build a ZIP archive from `[{ name, data }]`. Names must be forward-slash
 * relative paths; they are sorted so the output is reproducible.
 */
export function createZip(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of sorted) {
    if (entry.name.startsWith('/') || entry.name.split('/').includes('..') || entry.name.includes('\\')) {
      fail(`unsafe archive entry name: ${entry.name}`);
    }
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, body);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4); // version made by
    dir.writeUInt16LE(20, 6); // version needed
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt16LE(DOS_TIME, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: regular file, 0644
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);

    offset += local.length + name.length + body.length;
  }

  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuffer, end]);
}

/** Read a ZIP back into `[{ name, data }]`. Used for post-build verification. */
export function readZip(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) fail('not a ZIP archive (end of central directory not found)');
  const count = buffer.readUInt16LE(eocd + 10);
  let pos = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) fail('corrupt ZIP central directory');
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compressed = buffer.readUInt32LE(pos + 20);
    const size = buffer.readUInt32LE(pos + 24);
    const nameLength = buffer.readUInt16LE(pos + 28);
    const extraLength = buffer.readUInt16LE(pos + 30);
    const commentLength = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const body = buffer.subarray(start, start + compressed);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    if (data.length !== size || crc32(data) !== crc) fail(`checksum mismatch for ${name}`);
    entries.push({ name, data });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/* ------------------------------------------------------------------ */
/* Manifest checks                                                     */
/* ------------------------------------------------------------------ */

function readManifest(file, label) {
  if (!fs.existsSync(file)) fail(`${label} not found at ${file}`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fail(`${label} is not valid JSON: ${error.message}`);
  }
}

function assertManifest(manifest, label) {
  for (const field of ['manifest_version', 'name', 'version']) {
    if (!(field in manifest)) fail(`${label} is missing the required field "${field}"`);
  }
  if (![2, 3].includes(Number(manifest.manifest_version))) {
    fail(`unsupported manifest_version ${manifest.manifest_version} in ${label}; expected 2 or 3`);
  }
  if (!/^\d+(\.\d+){0,3}$/.test(String(manifest.version))) {
    fail(`${label} has an invalid version "${manifest.version}"`);
  }
}

function referencedFiles(manifest) {
  const files = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value) files.add(value);
  };
  add(manifest.background?.service_worker);
  for (const script of manifest.background?.scripts || []) add(script);
  add(manifest.browser_action?.default_popup);
  add(manifest.action?.default_popup);
  add(manifest.options_ui?.page);
  for (const entry of manifest.content_scripts || []) {
    for (const script of entry.js || []) add(script);
    for (const style of entry.css || []) add(style);
  }
  for (const value of Object.values(manifest.icons || {})) add(value);
  for (const value of Object.values(manifest.action?.default_icon || {})) add(value);
  return [...files].sort();
}

function assertReferenced(manifest, dir, label) {
  const missing = referencedFiles(manifest).filter((file) => !fs.existsSync(path.join(dir, file)));
  if (missing.length) fail(`${label} references missing files: ${missing.join(', ')}`);
}

/* ------------------------------------------------------------------ */
/* Packaging                                                           */
/* ------------------------------------------------------------------ */

function listFiles(dir, base = dir) {
  const out = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith('.')) continue; // dotfiles never ship
    const full = path.join(dir, item.name);
    if (item.isSymbolicLink()) fail(`refusing to package symbolic link: ${full}`);
    if (item.isDirectory()) out.push(...listFiles(full, base));
    else if (item.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function verifyZip(buffer, label) {
  const entries = readZip(buffer);
  if (!entries.some((entry) => entry.name === 'manifest.json')) {
    fail(`packaging error (${label}): manifest.json is not at the archive root`);
  }
  console.log(`Archive layout OK (${label}): ${entries.length} entries, manifest.json at root.`);
}

function buildFirefox(source, out) {
  const manifest = readManifest(path.join(source, 'manifest.json'), 'manifest.json');
  assertManifest(manifest, 'firefox');
  assertReferenced(manifest, source, 'firefox');
  console.log(`Manifest OK (firefox): ${manifest.name} ${manifest.version} (MV${manifest.manifest_version})`);

  const entries = listFiles(source)
    .filter((name) => !CHROMIUM_ONLY.has(name))
    .map((name) => ({ name, data: fs.readFileSync(path.join(source, name)) }));
  const zip = createZip(entries);
  verifyZip(zip, 'firefox');

  fs.mkdirSync(out, { recursive: true });
  const target = path.join(out, 'arbiter-extension.xpi');
  fs.writeFileSync(target, zip);
  console.log(`Built ${target} (${(zip.length / 1024).toFixed(1)} KB)`);
  return [target];
}

function buildChromium(source, out) {
  const manifestFile = path.join(source, 'manifest.chromium.json');
  const manifest = readManifest(manifestFile, 'manifest.chromium.json');
  assertManifest(manifest, 'chromium');
  if (!manifest.background?.service_worker) fail('manifest.chromium.json must declare background.service_worker');
  if (manifest.browser_specific_settings) fail('manifest.chromium.json must not declare browser_specific_settings');
  assertReferenced(manifest, source, 'chromium');
  console.log(`Manifest OK (chromium): ${manifest.name} ${manifest.version} (MV${manifest.manifest_version})`);

  const unpacked = path.join(out, 'chromium');
  fs.rmSync(unpacked, { recursive: true, force: true });
  const entries = [];
  for (const name of listFiles(source)) {
    if (name === 'manifest.json' || name === 'manifest.chromium.json') continue;
    const data = fs.readFileSync(path.join(source, name));
    fs.mkdirSync(path.dirname(path.join(unpacked, name)), { recursive: true });
    fs.writeFileSync(path.join(unpacked, name), data);
    entries.push({ name, data });
  }
  const manifestData = fs.readFileSync(manifestFile);
  fs.writeFileSync(path.join(unpacked, 'manifest.json'), manifestData);
  entries.push({ name: 'manifest.json', data: manifestData });

  // Re-validate the staged tree so a bad copy can never ship.
  assertReferenced(readManifest(path.join(unpacked, 'manifest.json'), 'staged manifest'), unpacked, 'chromium (staged)');

  const zip = createZip(entries);
  verifyZip(zip, 'chromium');
  const target = path.join(out, 'arbiter-chromium.zip');
  fs.writeFileSync(target, zip);
  console.log(`Built ${target} (${(zip.length / 1024).toFixed(1)} KB)`);
  console.log(`Unpacked Chromium build staged at ${unpacked}`);
  return [unpacked, target];
}

export function build({ target = 'both', source = path.join(ROOT, 'extension'), out = path.join(ROOT, 'dist') } = {}) {
  if (!['both', 'firefox', 'chromium'].includes(target)) fail(`unknown target "${target}"`);
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) fail(`source directory not found at ${source}`);
  const built = [];
  if (target === 'both' || target === 'firefox') built.push(...buildFirefox(source, out));
  if (target === 'both' || target === 'chromium') built.push(...buildChromium(source, out));
  return built;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') args.target = argv[++i];
    else if (arg === '--source') args.source = path.resolve(argv[++i]);
    else if (arg === '--out') args.out = path.resolve(argv[++i]);
    else if (arg === '-h' || arg === '--help') args.help = true;
    else fail(`unknown option: ${arg}`);
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log('Usage: node scripts/build-extension.js [--target firefox|chromium|both] [--source dir] [--out dir]');
    } else {
      console.log('Arbiter extension build');
      for (const artifact of build(args)) console.log(`Artifact: ${artifact}`);
    }
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exit(error instanceof BuildError ? 1 : 2);
  }
}
