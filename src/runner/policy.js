/* Pure command policy for the runner.
 *
 * Everything here is synchronous and side-effect free: no fs, no spawn, no
 * clocks. That makes the decision trivially testable and safe to call on
 * untrusted input before anything is executed.
 *
 * The decision pipeline mirrors the extension engine:
 *   1. validate shape (empty / oversized is EINVAL)
 *   2. classify risk with the shared risk engine
 *   3. apply the denylist/allowlist profile (deny always wins)
 *   4. enforce mode ("read" allows only provably read-only low-risk commands)
 *   5. block critical commands when configured to
 *
 * Dry-run never changes allow/deny; it only reports that nothing will spawn.
 */

import { analyzeCommand } from '../engine/risk.js';
import { redactSecrets } from '../util/redact.js';

/** Output provenance marker: runner output is never trusted. */
export const PROVENANCE = 'untrusted';

export const MAX_COMMAND_CHARS = 8_000;
export const MAX_ARGV_ENTRIES = 512;
export const MAX_ARGV_ENTRY_CHARS = 65_536;

const MODES = Object.freeze(['read', 'full']);
const REDACTION_MARKER = /\[REDACTED(?:-JWT)?\]/g;

function asText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function runtimeFor(shell) {
  const name = asText(shell).toLowerCase();
  if (name === 'cmd' || name === 'cmd.exe' || name === 'batch') return 'cmd';
  if (name === 'node' || name === 'nodejs') return 'node';
  if (name === 'python' || name === 'python3' || name === 'py') return 'python';
  if (name === 'bash' || name === 'sh' || name === 'zsh' || name === 'dash' || name === 'ash') return 'bash';
  return 'powershell';
}

function compileMatcher(pattern) {
  const raw = asText(pattern);
  if (!raw) return null;
  if (raw.length >= 2 && raw.startsWith('/') && raw.endsWith('/')) {
    const body = raw.slice(1, -1);
    try {
      const re = new RegExp(body, 'i');
      return { pattern: raw, test: (text) => re.test(text) };
    } catch {
      // An invalid regex is treated as a literal substring; it must not throw
      // and must not silently disappear from the profile.
      const needle = raw.toLowerCase();
      return { pattern: raw, test: (text) => text.includes(needle) };
    }
  }
  const needle = raw.toLowerCase();
  return { pattern: raw, test: (text) => text.includes(needle) };
}

/**
 * Deny wins over allow. An empty allow list means "allow everything not
 * denied". Patterns are case-insensitive substrings, or /regex/ when wrapped
 * in slashes. Returns the matched pattern (or null).
 */
export function checkProfile(command, { allow = [], deny = [] } = {}) {
  const text = asText(command).toLowerCase();
  for (const pattern of Array.isArray(deny) ? deny : []) {
    const matcher = compileMatcher(pattern);
    if (matcher && matcher.test(text)) return { allowed: false, matched: matcher.pattern };
  }
  const allowList = Array.isArray(allow) ? allow.filter(Boolean) : [];
  if (!allowList.length) return { allowed: true, matched: null };
  for (const pattern of allowList) {
    const matcher = compileMatcher(pattern);
    if (matcher && matcher.test(text)) return { allowed: true, matched: matcher.pattern };
  }
  return { allowed: false, matched: null };
}

/** Risk classification wrapper returning exactly {level,score,readOnly,reasons,tags}. */
export function classify(command, shell = 'powershell') {
  const result = analyzeCommand(asText(command), runtimeFor(shell));
  return {
    level: result.level,
    score: result.score,
    readOnly: Boolean(result.readOnly),
    reasons: Array.isArray(result.reasons) ? result.reasons : [],
    tags: Array.isArray(result.tags) ? result.tags : [],
  };
}

function countMarkers(text) {
  const matches = asText(text).match(REDACTION_MARKER);
  return matches ? matches.length : 0;
}

/**
 * Redact secrets from text. Never throws. `count` is the number of redaction
 * markers introduced (clamped at >= 0); paths and non-secret text survive.
 */
export function redactText(text, { enabled = true } = {}) {
  const original = asText(text);
  if (!enabled) return { text: original, redacted: false, count: 0 };
  try {
    const output = redactSecrets(original);
    let count = Math.max(0, countMarkers(output) - countMarkers(original));
    if (count === 0 && output !== original) count = 1;
    return { text: output, redacted: output !== original, count };
  } catch {
    return { text: original, redacted: false, count: 0 };
  }
}

/**
 * Mark text as untrusted-provenance output. Intentionally a no-op so callers
 * can pipe every output frame through it; the marker itself is PROVENANCE.
 */
export function markProvenance(text) {
  return text;
}

/**
 * Decide whether an exec request may run.
 *
 * Modes: "read" only allows `readOnly && level === "low"`; "full" allows
 * everything except critical commands when `blockCritical` is set. Any other
 * mode is treated as "full".
 */
export function decide({
  argv = null,
  command = null,
  shell = 'powershell',
  cwd = null,
  env = null,
  profile = {},
  mode = 'full',
  dryRun = undefined,
  dry_run = undefined,
  blockCritical = false,
  config = null,
} = {}) {
  const requestedMode = asText(mode) || 'full';
  const resolvedMode = requestedMode === 'read' ? 'read' : 'full';
  const block = typeof blockCritical === 'boolean'
    ? blockCritical
    : Boolean(config && config.blockCritical);
  const isDryRun = Boolean(dryRun === undefined ? dry_run : dryRun);

  let resolvedArgv = [];
  if (Array.isArray(argv)) resolvedArgv = argv.map((item) => asText(item));
  else if (argv !== null && argv !== undefined) {
    return denied('EINVAL', 'argv must be an array of strings', { argv: [], command: '', dryRun: isDryRun });
  }

  const explicitCommand = command === null || command === undefined ? '' : asText(command);
  const commandText = explicitCommand.trim() || resolvedArgv.join(' ').trim();

  if (!commandText) {
    return denied('EINVAL', 'Command is empty', { argv: resolvedArgv, command: '', dryRun: isDryRun });
  }
  if (explicitCommand.length > MAX_COMMAND_CHARS) {
    return denied('EINVAL', `Command exceeds ${MAX_COMMAND_CHARS} characters`, { argv: resolvedArgv, command: explicitCommand.slice(0, 200), dryRun: isDryRun });
  }
  if (resolvedArgv.length > MAX_ARGV_ENTRIES) {
    return denied('EINVAL', `argv exceeds ${MAX_ARGV_ENTRIES} entries`, { argv: resolvedArgv.slice(0, MAX_ARGV_ENTRIES), command: commandText.slice(0, 200), dryRun: isDryRun });
  }
  for (const entry of resolvedArgv) {
    if (entry.length > MAX_ARGV_ENTRY_CHARS) {
      return denied('EINVAL', `An argv entry exceeds ${MAX_ARGV_ENTRY_CHARS} characters`, { argv: [], command: commandText.slice(0, 200), dryRun: isDryRun });
    }
  }

  const risk = classify(commandText, shell);

  const profileResult = checkProfile(commandText, profile || {});
  if (!profileResult.allowed) {
    const reason = profileResult.matched
      ? `profile denied: matched ${profileResult.matched}`
      : 'profile denied: command is not in the allow list';
    return denied('EDENIED', reason, { argv: resolvedArgv, command: commandText, risk, profileResult, mode: resolvedMode, dryRun: isDryRun });
  }

  if (resolvedMode === 'read' && !(risk.readOnly && risk.level === 'low')) {
    return denied('EDENIED', 'read-only', { argv: resolvedArgv, command: commandText, risk, profileResult, mode: resolvedMode, dryRun: isDryRun });
  }

  if (risk.level === 'critical' && block) {
    return denied('EDENIED', 'critical command blocked by policy', { argv: resolvedArgv, command: commandText, risk, profileResult, mode: resolvedMode, dryRun: isDryRun });
  }

  return {
    allowed: true,
    code: 'OK',
    reason: null,
    argv: resolvedArgv,
    command: commandText,
    mode: resolvedMode,
    dryRun: isDryRun,
    level: risk.level,
    score: risk.score,
    readOnly: risk.readOnly,
    tags: risk.tags,
    reasons: risk.reasons,
    profile: { matched: profileResult.matched },
    cwd: cwd === null || cwd === undefined ? null : asText(cwd),
    env: env && typeof env === 'object' ? { ...env } : null,
    provenance: PROVENANCE,
  };
}

function denied(code, reason, { argv = [], command = '', risk = null, profileResult = null, mode = 'full', dryRun = false } = {}) {
  return {
    allowed: false,
    code,
    reason,
    argv,
    command,
    mode,
    dryRun,
    level: risk ? risk.level : null,
    score: risk ? risk.score : null,
    readOnly: risk ? risk.readOnly : false,
    tags: risk ? risk.tags : [],
    reasons: risk ? risk.reasons : [],
    profile: profileResult ? { matched: profileResult.matched } : null,
    provenance: PROVENANCE,
  };
}

/** Public, non-sensitive summary of the runner policy for handshakes/docs. */
export function describePolicy(config = {}) {
  const source = config && typeof config === 'object' ? config : {};
  const runner = source.runner && typeof source.runner === 'object' ? source.runner : {};
  const profile = runner.profile && typeof runner.profile === 'object' ? runner.profile : {};
  const allow = Array.isArray(profile.allow) ? profile.allow.map(asText).filter(Boolean) : [];
  const deny = Array.isArray(profile.deny) ? profile.deny.map(asText).filter(Boolean) : [];
  return {
    block_critical: source.blockCritical !== false,
    redact: runner.redact !== false,
    dry_run: Boolean(runner.dryRun),
    profile: { allow, deny },
    allow: allow.slice(),
    deny: deny.slice(),
    modes: MODES.slice(),
    max_command_chars: MAX_COMMAND_CHARS,
    max_argv_entries: MAX_ARGV_ENTRIES,
    provenance: PROVENANCE,
  };
}
