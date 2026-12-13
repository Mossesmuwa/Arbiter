/* Privilege detection for the runner handshake and per-exec `elevation`.
 *
 * Nothing is inferred from a command string. On Windows the answer comes from
 * `whoami /user` and `whoami /groups` (integrity SID + Administrators
 * membership); on Linux from `id -u` and a non-interactive `sudo -n true`.
 *
 * The probe is cached for 30 seconds so a burst of execs does not spawn a
 * `whoami` for every request. `refresh()` clears the cache.
 */

import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 30_000;

// Windows integrity level SIDs (mandatory label).
const INTEGRITY = Object.freeze({
  'S-1-16-4096': 'low',
  'S-1-16-8192': 'medium',
  'S-1-16-12288': 'high',
  'S-1-16-16384': 'system',
});

const INTEGRITY_RANK = Object.freeze({ low: 0, medium: 1, high: 2, system: 3 });

const SYSTEM_USER_SID = 'S-1-5-18';
const ADMIN_GROUP_SID = 'S-1-5-32-544';

const cache = new Map(); // platform -> { at, value }

/** Clear the cached privilege probe (used by tests and after a settings change). */
export function refresh() {
  cache.clear();
}

function fallback(reason) {
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {
    user = '';
  }
  return {
    current: 'medium',
    can_elevate: false,
    user,
    sid: null,
    admin: false,
    notes: [`privilege probe failed: ${reason}`],
  };
}

/** Minimal CSV line parser: handles quoted commas and doubled quotes. */
function parseCsvLine(line) {
  const values = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      values.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  values.push(current);
  return values.map((value) => value.trim());
}

function csvRows(stdout) {
  return String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(parseCsvLine);
}

function currentUser() {
  try {
    return os.userInfo().username || '';
  } catch {
    return '';
  }
}

async function probeWindows() {
  const user = currentUser();
  const notes = [];
  const opts = { windowsHide: true, timeout: 3_000, encoding: 'utf8', maxBuffer: 1024 * 1024 };

  let userRows = [];
  let groupRows = [];
  let sid = null;

  try {
    const { stdout } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'], opts);
    userRows = csvRows(stdout);
    if (userRows.length && userRows[0].length >= 2) sid = userRows[0][1] || null;
    notes.push('checked whoami /user');
  } catch (error) {
    notes.push(`whoami /user failed: ${error.message || error}`);
  }

  try {
    const { stdout } = await execFileAsync('whoami', ['/groups', '/fo', 'csv', '/nh'], opts);
    groupRows = csvRows(stdout);
    notes.push('checked whoami /groups');
  } catch (error) {
    notes.push(`whoami /groups failed: ${error.message || error}`);
  }

  const groups = groupRows
    .filter((row) => row.length >= 2)
    .map((row) => ({ name: row[0], sid: row[1], attributes: row[2] ?? '' }));

  let integrity = null;
  for (const group of groups) {
    const level = INTEGRITY[group.sid];
    if (!level) continue;
    if (integrity === null || INTEGRITY_RANK[level] > INTEGRITY_RANK[integrity]) integrity = level;
  }

  if (sid === SYSTEM_USER_SID) integrity = 'system';

  let current = integrity || 'medium';

  const adminGroup = groups.find((group) => group.sid === ADMIN_GROUP_SID);
  const admin = Boolean(adminGroup) && !/deny only/i.test(adminGroup.attributes);
  const canElevate = admin && current !== 'high' && current !== 'system';

  if (integrity) notes.push(`integrity level: ${integrity}`);
  else notes.push('no integrity SID reported; assuming medium');
  notes.push(adminGroup ? `administrator group: ${admin ? 'member' : 'deny-only'}` : 'administrator group: not a member');
  if (canElevate) notes.push('elevation is possible only through a UAC consent prompt');

  return {
    current,
    can_elevate: canElevate,
    user,
    sid,
    admin,
    notes,
  };
}

async function probeLinux() {
  const user = currentUser();
  const notes = [];
  const opts = { windowsHide: true, timeout: 2_000, encoding: 'utf8' };

  let uid = null;
  try {
    const { stdout } = await execFileAsync('id', ['-u'], opts);
    uid = Number.parseInt(String(stdout).trim(), 10);
    if (!Number.isInteger(uid)) uid = null;
    notes.push(`checked id -u${uid === null ? '' : ` (${uid})`}`);
  } catch (error) {
    notes.push(`id -u failed: ${error.message || error}`);
  }

  const isRoot = uid === 0;
  let sudo = false;
  if (!isRoot) {
    try {
      await execFileAsync('sudo', ['-n', 'true'], { ...opts, timeout: 2_000 });
      sudo = true;
      notes.push('sudo -n true succeeded; passwordless elevation is available');
    } catch {
      notes.push('sudo -n true failed; elevation would require an interactive password');
    }
  }

  const current = isRoot ? 'high' : 'medium';
  const admin = isRoot || sudo;
  const canElevate = !isRoot && sudo;
  if (isRoot) notes.push('running as root');

  return {
    current,
    can_elevate: canElevate,
    user,
    sid: null,
    admin,
    notes,
  };
}

async function probe(platform) {
  if (platform === 'win32') return probeWindows();
  if (platform === 'linux') return probeLinux();

  // Other POSIX platforms: report a conservative medium with an honest note.
  let uid = null;
  try {
    const { stdout } = await execFileAsync('id', ['-u'], { windowsHide: true, timeout: 2_000, encoding: 'utf8' });
    uid = Number.parseInt(String(stdout).trim(), 10);
  } catch {
    /* best effort */
  }
  const isRoot = uid === 0;
  return {
    current: isRoot ? 'high' : 'medium',
    can_elevate: false,
    user: currentUser(),
    sid: null,
    admin: isRoot,
    notes: [`privilege probe is not specialized for platform: ${platform}`],
  };
}

/**
 * Detect the runner's current privilege.
 * Never throws: any failure yields a conservative medium/no-elevation result.
 */
export async function detectPrivilege({ platform = process.platform } = {}) {
  const key = String(platform);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  let value;
  try {
    value = await probe(key);
  } catch (error) {
    value = fallback(error && error.message ? error.message : String(error));
  }

  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Reduce a privilege result to the fields echoed in the handshake / exec reply. */
export function injectionFor(privilege) {
  const source = privilege && typeof privilege === 'object' ? privilege : {};
  return {
    current: source.current ?? 'medium',
    can_elevate: Boolean(source.can_elevate),
    user: typeof source.user === 'string' ? source.user : '',
    sid: source.sid ?? null,
    admin: Boolean(source.admin),
  };
}

const ELEVATION = Object.freeze({
  uac: {
    method: 'uac',
    documented_prompt:
      'Windows displays a User Account Control consent prompt on the secure desktop. Arbiter never clicks it for you; approve it yourself or start the service elevated.',
  },
  sudo: {
    method: 'sudo',
    documented_prompt:
      'sudo asks for your password on the controlling terminal (or reuses a cached timestamp). Arbiter never types a password for you.',
  },
  none: {
    method: 'none',
    documented_prompt:
      'Arbiter does not elevate silently. Run the service with the desired privilege or target an approved remote host.',
  },
});

/** Document the interactive prompt an elevation method uses. */
export function describeElevation(kind) {
  const entry = ELEVATION[kind] || ELEVATION.none;
  let supported = false;
  if (entry.method === 'uac') supported = process.platform === 'win32';
  else if (entry.method === 'sudo') supported = process.platform !== 'win32';
  return {
    method: entry.method,
    documented_prompt: entry.documented_prompt,
    supported,
  };
}

export default detectPrivilege;
