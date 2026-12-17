import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Saved command rules and protected paths.
 *
 * Rules let you say "always allow `git status`" or "never allow `git push`"
 * once instead of answering the same approval card forever. They are checked by
 * the service itself, so they apply the same to the extension, MCP and scripts.
 *
 * Safety properties (each one is covered by tests):
 *   - A deny rule beats everything, in every access mode, and it also matches
 *     any single segment of a compound command (`ls && git push` is blocked by
 *     a `git push*` rule).
 *   - An allow rule only matches a *simple* command: no `;`, `&`, `|`, redirects,
 *     substitution or newlines. `git status*` therefore can never green-light
 *     `git status; rm -rf ~`.
 *   - Allow rules never override a critical-risk block, Read-only mode or a
 *     protected path.
 */

export const MAX_RULES = 100;
export const MAX_PATTERN_LENGTH = 300;

/** Places where a stray write or read does lasting damage. Always ask. */
export const DEFAULT_PROTECTED_PATHS = Object.freeze([
  '~/.ssh',
  '~/.gnupg',
  '~/.aws',
  '~/.kube',
  '~/.config/gcloud',
  '~/.arbiter',
  '~/.netrc',
  '~/.git-credentials',
]);

export function normalizeRules(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const rules = [];
  for (const entry of value) {
    const effect = entry?.effect === 'deny' ? 'deny' : entry?.effect === 'allow' ? 'allow' : null;
    const pattern = collapse(entry?.pattern);
    if (!effect || !pattern || pattern.length > MAX_PATTERN_LENGTH) continue;
    const key = `${effect}\u0000${pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push({ effect, pattern });
    if (rules.length >= MAX_RULES) break;
  }
  return rules;
}

export function normalizeProtectedPaths(value) {
  if (!Array.isArray(value)) return [...DEFAULT_PROTECTED_PATHS];
  const seen = new Set();
  const list = [];
  for (const entry of value) {
    const item = String(entry ?? '').trim();
    if (!item || item.length > MAX_PATTERN_LENGTH || seen.has(item)) continue;
    seen.add(item);
    list.push(item);
    if (list.length >= MAX_RULES) break;
  }
  return list;
}

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** `*` matches any run of characters; everything else is literal. Whole-string match. */
export function matchesPattern(pattern, command) {
  const p = collapse(pattern);
  const c = collapse(command);
  if (!p || !c) return false;
  const source = p.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`, 's').test(c);
}

/** No control operators, redirects, substitution, variables or newlines. */
export function isSimpleCommand(command) {
  const text = String(command ?? '');
  if (!text.trim()) return false;
  return !/[;&|<>`$\n\r]/.test(text);
}

function segmentsOf(command) {
  return String(command ?? '')
    .split(/&&|\|\||[;&|\n\r]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * @returns {{ verdict: 'deny'|'allow'|null, rule: object|null }}
 */
export function evaluateCommandRules(rules, command) {
  const list = Array.isArray(rules) ? rules : [];
  const whole = collapse(command);
  if (!whole) return { verdict: null, rule: null };

  const segments = segmentsOf(command);
  for (const rule of list) {
    if (rule.effect !== 'deny') continue;
    if (matchesPattern(rule.pattern, whole) || segments.some((segment) => matchesPattern(rule.pattern, segment))) {
      return { verdict: 'deny', rule };
    }
  }
  if (isSimpleCommand(command)) {
    for (const rule of list) {
      if (rule.effect === 'allow' && matchesPattern(rule.pattern, whole)) return { verdict: 'allow', rule };
    }
  }
  return { verdict: null, rule: null };
}

export function expandHome(value, home = os.homedir()) {
  const text = String(value ?? '');
  if (text === '~') return home;
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(home, text.slice(2));
  return text;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `candidate` is a protected path or lives inside one. */
/**
 * Resolve symlinks and Windows 8.3 short names (`RUNNER~1`) for the part of the
 * path that exists, keeping the rest as written. Without this a protected folder
 * could be reached through a symlink or a short name and not be recognised.
 */
export function canonicalize(value) {
  const resolved = path.resolve(value);
  let current = resolved;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(target, base) {
  if (samePath(target, base)) return true;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return process.platform === 'win32' ? target.toLowerCase().startsWith(prefix.toLowerCase()) : target.startsWith(prefix);
}

export function pathIsProtected(candidate, protectedPaths, home = os.homedir()) {
  if (!candidate || !Array.isArray(protectedPaths) || protectedPaths.length === 0) return false;
  const rawTarget = path.resolve(expandHome(candidate, home));
  const targets = [...new Set([rawTarget, canonicalize(rawTarget)])];
  for (const entry of protectedPaths) {
    const rawBase = path.resolve(expandHome(entry, home));
    const bases = [...new Set([rawBase, canonicalize(rawBase)])];
    if (targets.some((target) => bases.some((base) => isInside(target, base)))) return true;
  }
  return false;
}

/**
 * Best-effort check for a command that names a protected path in any common
 * spelling (`~/.ssh`, `$HOME/.ssh`, `${HOME}/.ssh`, or the absolute path).
 * Paths reached indirectly (`cd ~ && cat .ssh/id_rsa`) are not caught here;
 * the file tools check exact resolved paths and the risk engine still flags
 * credential paths.
 */
export function commandTouchesProtectedPath(command, protectedPaths, home = os.homedir()) {
  const text = String(command ?? '');
  if (!text || !Array.isArray(protectedPaths)) return null;
  for (const entry of protectedPaths) {
    const tilde = String(entry);
    const absolute = path.resolve(expandHome(tilde, home));
    const relative = tilde.startsWith('~/') ? tilde.slice(2) : null;
    const forms = [tilde, absolute];
    if (relative) forms.push(`$HOME/${relative}`, `\${HOME}/${relative}`);
    for (const form of forms) {
      const index = text.indexOf(form);
      if (index === -1) continue;
      // Match whole path components: `~/.ssh` must not match `~/.sshfoo`.
      const next = text[index + form.length];
      if (next === undefined || !/[A-Za-z0-9_.-]/.test(next)) return entry;
    }
  }
  return null;
}
