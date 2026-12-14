#!/usr/bin/env node
/**
 * Syntax-check every JavaScript file in the project with `node --check`.
 *
 * The browser extension and the control panel are plain scripts that no test
 * loads in a browser, so a typo there would otherwise ship unnoticed. This is
 * a cheap guard that runs on every platform with no dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'dist', '.git', 'target', 'coverage']);
const FOLDERS = ['src', 'public', 'extension', 'scripts', 'tests', 'desktop'];

function collect(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(item.name) || item.name.startsWith('.')) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) collect(full, out);
    else if (/\.(?:js|mjs|cjs)$/.test(item.name)) out.push(full);
  }
  return out;
}

const files = FOLDERS.flatMap((folder) => collect(path.join(ROOT, folder)));
let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed += 1;
    console.error(`\n${path.relative(ROOT, file)}\n${(result.stderr || result.stdout).trim()}`);
  }
}

if (failed) {
  console.error(`\n${failed} of ${files.length} files have syntax errors.`);
  process.exit(1);
}
console.log(`Syntax OK: ${files.length} JavaScript files checked.`);
