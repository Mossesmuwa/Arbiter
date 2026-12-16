#!/usr/bin/env node
/**
 * Bump the Arbiter version everywhere it is written down, so a release never
 * ships with a manifest, installer and service that disagree.
 *
 *   node scripts/set-version.js 0.2.0
 *   node scripts/set-version.js 0.2.0 --check   # only report what is out of sync
 *
 * The current version is read from package.json. Test fixtures that merely need
 * "some client version" are deliberately left alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
  'package.json',
  'package-lock.json',
  'src/config.js',
  'public/assets/app.js',
  'public/assets/ws.js',
  'extension/manifest.json',
  'extension/manifest.chromium.json',
  'extension/content/content.js',
  'extension/popup/popup.js',
  'installer/arbiter.iss',
  'scripts/install.ps1',
  'scripts/uninstall.ps1',
  'scripts/build-installer.ps1',
  'desktop/src-tauri/Cargo.toml',
  'desktop/src-tauri/tauri.conf.json',
];

const args = process.argv.slice(2);
const next = args.find((arg) => /^\d+\.\d+\.\d+$/.test(arg));
const checkOnly = args.includes('--check');
if (!next) {
  console.error('usage: node scripts/set-version.js <major.minor.patch> [--check]');
  process.exit(2);
}

const current = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const escape = (value) => value.replace(/\./g, '\\.');
// "0.1.0" and the four-part Windows form "0.1.0.0", but never a longer number such as "10.1.0".
const pattern = new RegExp(`(?<![\\d.])${escape(current)}(\\.0)?(?![\\d])`, 'g');

let changed = 0;
for (const file of FILES) {
  const full = path.join(ROOT, file);
  if (!fs.existsSync(full)) continue;
  const before = fs.readFileSync(full, 'utf8');
  let hits = 0;
  let after = before.replace(pattern, (match, fourth) => {
    hits += 1;
    return fourth ? `${next}.0` : next;
  });
  if (file === 'package-lock.json') {
    // Only the root package entries carry the project version; leave dependency versions alone.
    const lock = JSON.parse(before);
    hits = 0;
    if (lock.version === current) { lock.version = next; hits += 1; }
    if (lock.packages?.['']?.version === current) { lock.packages[''].version = next; hits += 1; }
    after = `${JSON.stringify(lock, null, 2)}\n`;
  }
  if (hits === 0) continue;
  changed += 1;
  console.log(`${checkOnly ? 'would update' : 'updated'} ${file} (${hits})`);
  if (!checkOnly && after !== before) fs.writeFileSync(full, after);
}
console.log(`${current} -> ${next}: ${changed} file(s) ${checkOnly ? 'out of sync' : 'updated'}.`);
