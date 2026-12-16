import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_VERSION } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const json = (file) => JSON.parse(read(file));

// A release must not ship with a manifest, installer and service that disagree.
// `node scripts/set-version.js <x.y.z>` bumps all of these in one go.
const expected = json('package.json').version;

test('the service reports the package version', () => {
  assert.equal(APP_VERSION, expected);
});

test('both extension manifests carry the package version', () => {
  assert.equal(json('extension/manifest.json').version, expected);
  assert.equal(json('extension/manifest.chromium.json').version, expected);
});

test('package-lock root entries carry the package version', () => {
  const lock = json('package-lock.json');
  assert.equal(lock.version, expected);
  assert.equal(lock.packages[''].version, expected);
});

test('the control panel, installer scripts and desktop shell carry the package version', () => {
  assert.match(read('public/assets/app.js'), new RegExp(`APP_VERSION = "${expected.replace(/\./g, '\\.')}"`));
  assert.match(read('installer/arbiter.iss'), new RegExp(`MyAppVersion "${expected.replace(/\./g, '\\.')}"`));
  assert.match(read('scripts/install.ps1'), new RegExp(`Version = '${expected.replace(/\./g, '\\.')}'`));
  assert.equal(json('desktop/src-tauri/tauri.conf.json').version, expected);
  assert.match(read('desktop/src-tauri/Cargo.toml'), new RegExp(`^version = "${expected.replace(/\./g, '\\.')}"`, 'm'));
});

test('the changelog has an entry for the current version', () => {
  assert.match(read('CHANGELOG.md'), new RegExp(`^## ${expected.replace(/\./g, '\\.')} — `, 'm'));
});
