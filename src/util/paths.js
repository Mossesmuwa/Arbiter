import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

export class PathGuardError extends Error {
  constructor(message, code = 'outside-roots') {
    super(message);
    this.name = 'PathGuardError';
    this.code = code;
  }
}

export function expandPath(input, base = os.homedir()) {
  if (typeof input !== 'string') return '';
  let value = input.trim();
  if (!value) return '';
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  if (value === '~') value = os.homedir();
  if (value.startsWith(`~${path.sep}`) || value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(2));
  }
  value = value.replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole);
  value = value.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (whole, name) => process.env[name] ?? whole);
  if (!path.isAbsolute(value)) value = path.resolve(base, value);
  return path.normalize(value);
}

export function normalizeForCompare(input) {
  const resolved = path.resolve(input);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

export function isPathInside(root, target) {
  const rootNorm = normalizeForCompare(root);
  const targetNorm = normalizeForCompare(target);
  if (rootNorm === targetNorm) return true;
  const rel = path.relative(rootNorm, targetNorm);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function assertInsideRoots(roots, target) {
  for (const root of roots) {
    if (isPathInside(root, target)) return root;
  }
  throw new PathGuardError('Path is outside the allowed roots', 'outside-roots');
}

export function canonicalPath(input) {
  let current = path.resolve(input);
  const tail = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(input);
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(input);
}

export function truncateMiddle(text, max = 400) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  const half = Math.floor((max - 5) / 2);
  return `${value.slice(0, half)} ... ${value.slice(-half)}`;
}

export function quoteForDisplay(value) {
  return JSON.stringify(String(value ?? ''));
}
