import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { PlatformAdapter } from './adapter.js';

const execFileAsync = promisify(execFile);

const IS_LINUX = process.platform === 'linux';
const KILL_GRACE_MS = 1_500;
const CLOCK_TICKS = 100; // USER_HZ on every supported Linux architecture.
const PAGE_SIZE = 4_096; // Used only to convert /proc/<pid>/stat rss pages.

/**
 * POSIX path helper. Arbiter stores paths as strings, and the adapters must not
 * mix Windows separators into Linux state.
 */
export function pathJoin(...parts) {
  return path.posix.join(...parts);
}

/** Default Linux data directory. Mirrors Config.defaultDataDir(). */
export function defaultDataDir() {
  if (process.env.ARBITER_HOME) return path.posix.resolve(process.env.ARBITER_HOME);
  return path.posix.join(os.homedir(), '.arbiter');
}

function cleanMessage(value, max = 220) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

function utf8Locale(value) {
  const current = typeof value === 'string' ? value.trim() : '';
  // C.UTF-8 is built into glibc on all current mainstream distributions.
  return /utf-?8/i.test(current) ? current : 'C.UTF-8';
}

function findExecutable(name) {
  const search = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  for (const dir of search.split(':')) {
    if (!dir) continue;
    const full = path.posix.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile() && (stat.mode & 0o111)) return full;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function firstExecutable(names) {
  for (const name of names) {
    const found = findExecutable(name);
    if (found) return found;
  }
  return null;
}

function parseOsRelease(raw) {
  const result = {};
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[match[1]] = value;
  }
  return result;
}

async function readOsRelease() {
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      return parseOsRelease(await fs.promises.readFile(file, 'utf8'));
    } catch {
      /* try the next location */
    }
  }
  return {};
}

function parseProcStat(raw) {
  const open = raw.indexOf('(');
  const close = raw.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const name = raw.slice(open + 1, close);
  const rest = raw.slice(close + 2).trim().split(/\s+/);
  if (rest.length < 22) return null;
  return {
    name,
    state: rest[0],
    ppid: Number(rest[1]),
    utime: Number(rest[11]) || 0,
    stime: Number(rest[12]) || 0,
    starttime: Number(rest[19]) || 0,
    rssPages: Number(rest[21]) || 0,
  };
}

function ipv4FromHex(hex) {
  if (!/^[0-9a-fA-F]{8}$/.test(hex)) return '0.0.0.0';
  const bytes = [];
  for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  return bytes.join('.');
}

// /proc/net/tcp6 stores four 32-bit words, each in little-endian order.
function ipv6FromHex(hex) {
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return '::';
  const groups = [];
  for (let word = 0; word < 4; word += 1) {
    const chunk = hex.slice(word * 8, word * 8 + 8);
    const bytes = [];
    for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(chunk.slice(i, i + 2), 16));
    groups.push(((bytes[0] << 8) | bytes[1]).toString(16));
    groups.push(((bytes[2] << 8) | bytes[3]).toString(16));
  }
  return groups.join(':');
}

async function readPngSize(file) {
  try {
    const handle = await fs.promises.open(file, 'r');
    try {
      const buffer = Buffer.alloc(24);
      const { bytesRead } = await handle.read(buffer, 0, 24, 0);
      if (bytesRead < 24) return null;
      if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
      return `${buffer.readUInt32BE(16)}x${buffer.readUInt32BE(20)}`;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function runWithInput(file, args, input, timeout = 10_000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    } catch (error) {
      reject(error);
      return;
    }
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('Clipboard tool timed out'));
    }, timeout);
    timer.unref?.();
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(cleanMessage(stderr) || `Tool exited with ${code}`));
    });
    child.stdin.once('error', () => { /* reported through close */ });
    child.stdin.end(input);
  });
}

function systemdQuote(value) {
  const escaped = String(value)
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function desktopQuote(value) {
  const raw = String(value);
  if (raw && !/[\s"'\\`$<>~|&;*?#()]/.test(raw)) return raw;
  const escaped = raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/`/g, '\\`')
    .replace(/\$/g, '\\$');
  return `"${escaped}"`;
}

function writeFileAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode });
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function detectClipboard() {
  const wlCopy = findExecutable('wl-copy');
  const wlPaste = findExecutable('wl-paste');
  if (wlPaste && wlCopy) {
    return {
      name: 'wl-clipboard',
      read: { file: wlPaste, args: [] },
      write: { file: wlCopy, args: [] },
    };
  }
  const xclip = findExecutable('xclip');
  if (xclip) {
    return {
      name: 'xclip',
      read: { file: xclip, args: ['-selection', 'clipboard', '-o'] },
      write: { file: xclip, args: ['-selection', 'clipboard', '-i'] },
    };
  }
  const xsel = findExecutable('xsel');
  if (xsel) {
    return {
      name: 'xsel',
      read: { file: xsel, args: ['--clipboard', '--output'] },
      write: { file: xsel, args: ['--clipboard', '--input'] },
    };
  }
  return null;
}

function detectScreenshot() {
  const grim = findExecutable('grim');
  if (grim) return { name: 'grim', file: grim, args: (target) => [target] };
  const gnome = findExecutable('gnome-screenshot');
  if (gnome) return { name: 'gnome-screenshot', file: gnome, args: (target) => ['-f', target] };
  const imagemagick = findExecutable('import');
  if (imagemagick) return { name: 'import', file: imagemagick, args: (target) => [target] };
  const scrot = findExecutable('scrot');
  if (scrot) return { name: 'scrot', file: scrot, args: (target) => [target] };
  return null;
}

export class LinuxAdapter extends PlatformAdapter {
  constructor({ config, logger, rootDir } = {}) {
    super();
    this.config = config || {};
    this.logger = logger;
    this.rootDir = rootDir;
    this.tools = {
      bash: null,
      pwsh: null,
      node: process.execPath || null,
      python: null,
      git: null,
      notify: null,
      open: null,
      systemctl: null,
      clipboard: null,
      screenshot: null,
    };
    this.pwshVersion = null;
    this.startupMode = null;
    this.lastNotifyAt = 0;
  }

  get id() { return 'linux'; }
  get name() { return 'Linux'; }

  get homeDir() { return os.homedir(); }

  get configHome() {
    return process.env.XDG_CONFIG_HOME || pathJoin(this.homeDir, '.config');
  }

  get dataDir() {
    return this.config?.dir || defaultDataDir();
  }

  get systemdUnitPath() {
    return pathJoin(this.configHome, 'systemd', 'user', 'arbiter.service');
  }

  get autostartPath() {
    return pathJoin(this.configHome, 'autostart', 'arbiter.desktop');
  }

  get startupCommand() {
    const node = this.tools.node || process.execPath;
    const entry = pathJoin(this.rootDir || process.cwd(), 'src', 'index.js');
    return `${node} ${entry} --background`;
  }

  get preferredRuntimes() { return ['bash', 'pwsh', 'node', 'python']; }

  get capabilities() {
    const list = ['http', 'files', 'mcp'];
    if (this.tools.notify) list.push('notifications');
    if (this.startupMode) list.push('startup');
    const runtimes = [];
    if (this.tools.bash) runtimes.push('bash');
    if (this.tools.pwsh) runtimes.push('pwsh', 'powershell');
    if (this.tools.node) runtimes.push('node');
    if (this.tools.python) runtimes.push('python');
    return [...new Set([...runtimes, ...list])];
  }

  async init() {
    if (!IS_LINUX) throw new Error('LinuxAdapter can only run on Linux');
    this.tools.bash = findExecutable('bash') || (fs.existsSync('/bin/bash') ? '/bin/bash' : null);
    this.tools.pwsh = findExecutable('pwsh');
    this.tools.node = process.execPath || findExecutable('node');
    this.tools.python = findExecutable('python3') || findExecutable('python');
    this.tools.git = findExecutable('git');
    this.tools.notify = findExecutable('notify-send');
    this.tools.open = findExecutable('xdg-open');
    this.tools.systemctl = findExecutable('systemctl');
    this.tools.clipboard = detectClipboard();
    this.tools.screenshot = detectScreenshot();
    this.startupMode = this.detectStartupMode();
    if (this.tools.pwsh) this.pwshVersion = await this.readPwshVersion();
    this.logger?.debug('platform ready', {
      bash: this.tools.bash,
      pwsh: this.tools.pwsh,
      python: this.tools.python,
      node: this.tools.node,
      clipboard: this.tools.clipboard?.name || null,
      screenshot: this.tools.screenshot?.name || null,
      startup: this.startupMode,
    });
    return this;
  }

  detectStartupMode() {
    // A user systemd unit is preferred when the machine is actually booted with
    // systemd; otherwise fall back to the cross-desktop XDG autostart folder.
    if (this.tools.systemctl && fs.existsSync('/run/systemd/system') && this.homeDir) return 'systemd';
    if (this.homeDir) return 'autostart';
    return null;
  }

  async readPwshVersion() {
    try {
      const { stdout } = await execFileAsync(
        this.tools.pwsh,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
        { windowsHide: true, timeout: 8_000, encoding: 'utf8' },
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  getRuntime(runtime) {
    switch (runtime) {
      case 'bash':
        if (!this.tools.bash) throw new Error('bash is not installed or not on PATH');
        return { exe: this.tools.bash, kind: 'bash' };
      case 'powershell':
      case 'pwsh':
        if (!this.tools.pwsh) {
          throw new Error(
            runtime === 'pwsh'
              ? 'PowerShell 7 (pwsh) is not installed'
              : 'PowerShell is not installed on this Linux machine (install pwsh, or use the bash runtime)',
          );
        }
        return { exe: this.tools.pwsh, kind: 'ps' };
      case 'node':
        return { exe: this.tools.node || process.execPath, kind: 'node' };
      case 'python':
        if (!this.tools.python) throw new Error('Python 3 is not installed or not on PATH');
        return { exe: this.tools.python, kind: 'python' };
      case 'cmd':
        throw new Error('cmd.exe is not available on Linux; use the bash runtime');
      default:
        throw new Error(`Unsupported runtime: ${runtime}`);
    }
  }

  makeTempDir() {
    const base = this.config.tmpDir || os.tmpdir();
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    return fs.mkdtempSync(pathJoin(base, 'run-'));
  }

  buildSpawn(runtime, command, { cwd } = {}) {
    const tool = this.getRuntime(runtime);
    let tempDir = null;
    let cleanup = () => {};
    const ensureTemp = () => {
      if (!tempDir) {
        tempDir = this.makeTempDir();
        cleanup = () => {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
        };
      }
      return tempDir;
    };

    try {
      if (tool.kind === 'bash') {
        // The script is handed to bash as one argv entry. Nothing is
        // concatenated into a larger shell string, so quotes and spaces in the
        // command cannot break out of their argument.
        if (command.length <= 12_000 && !command.includes('\u0000')) {
          return { file: tool.exe, args: ['-lc', command], cleanup };
        }
        const scriptPath = pathJoin(ensureTemp(), 'command.sh');
        fs.writeFileSync(scriptPath, `${command}\n`, { encoding: 'utf8', mode: 0o600 });
        return { file: tool.exe, args: ['-l', scriptPath], cleanup };
      }

      if (tool.kind === 'ps') {
        const scriptPath = pathJoin(ensureTemp(), 'command.ps1');
        fs.writeFileSync(scriptPath, `${command}\n`, { encoding: 'utf8', mode: 0o600 });
        return {
          file: tool.exe,
          args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptPath],
          cleanup,
        };
      }

      if (tool.kind === 'node') {
        if (command.length <= 12_000 && !command.includes('\u0000')) {
          return { file: tool.exe, args: ['-e', command], cleanup };
        }
        const scriptPath = pathJoin(ensureTemp(), 'command.mjs');
        fs.writeFileSync(scriptPath, command, { encoding: 'utf8', mode: 0o600 });
        return { file: tool.exe, args: [scriptPath], cleanup };
      }

      // Python
      if (command.length <= 12_000 && !command.includes('\u0000')) {
        return { file: tool.exe, args: ['-u', '-c', command], cleanup };
      }
      const scriptPath = pathJoin(ensureTemp(), 'command.py');
      fs.writeFileSync(scriptPath, command, { encoding: 'utf8', mode: 0o600 });
      return { file: tool.exe, args: ['-u', scriptPath], cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  buildPersistent(runtime) {
    const tool = this.getRuntime(runtime);
    if (tool.kind === 'bash') {
      return { file: tool.exe, args: ['--noprofile', '--norc', '-i'] };
    }
    if (tool.kind === 'ps') {
      return { file: tool.exe, args: ['-NoLogo', '-NoProfile', '-Command', '-'] };
    }
    if (tool.kind === 'node') {
      return { file: tool.exe, args: ['-i'] };
    }
    return { file: tool.exe, args: ['-u', '-i'] };
  }

  spawnOptions(cwd, { stdin = false } = {}) {
    const resolved = path.resolve(String(cwd ?? ''));
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`Working directory does not exist: ${resolved}`);
    }
    if (!stat.isDirectory()) throw new Error(`Working directory is not a folder: ${resolved}`);

    const env = { ...process.env };
    delete env.ARBITER_TOKEN;
    delete env.ARBITER_HOME;
    env.LANG = utf8Locale(env.LANG);
    env.LC_ALL = utf8Locale(env.LC_ALL);
    env.PYTHONUNBUFFERED = '1';
    env.PYTHONIOENCODING = 'utf-8';
    env.TERM = env.TERM || 'dumb';
    // Empty prompt/readline hooks keep interactive sessions readable for a model.
    env.PS1 = '';
    env.PROMPT_COMMAND = '';
    return {
      cwd: resolved,
      env,
      windowsHide: true,
      detached: true,
      stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    };
  }

  signal(target, name) {
    if (!target) return false;
    try {
      process.kill(target, name);
      return true;
    } catch (error) {
      if (error.code === 'EPERM') this.logger?.debug('kill permission denied', { target, signal: name });
      return false;
    }
  }

  killTree(pid, child) {
    const numeric = Number(pid);
    if (Number.isInteger(numeric) && numeric > 0) {
      const group = -Math.abs(numeric);
      // Each run is spawned detached, so the pid is its process-group leader.
      if (!this.signal(group, 'SIGTERM')) this.signal(numeric, 'SIGTERM');
      const timer = setTimeout(() => {
        if (!this.signal(group, 'SIGKILL')) this.signal(numeric, 'SIGKILL');
        try { child?.kill('SIGKILL'); } catch { /* ignore */ }
      }, KILL_GRACE_MS);
      timer.unref?.();
      return;
    }
    try { child?.kill('SIGTERM'); } catch { /* ignore */ }
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL'); } catch { /* ignore */ }
    }, KILL_GRACE_MS);
    timer.unref?.();
  }

  async killProcess({ pid = null, name = '', force = true } = {}) {
    const numeric = Number(pid);
    if (Number.isInteger(numeric) && numeric > 0) {
      try {
        process.kill(numeric, force ? 'SIGKILL' : 'SIGTERM');
        return { ok: true, message: `Sent ${force ? 'SIGKILL' : 'SIGTERM'} to PID ${numeric}` };
      } catch (error) {
        return { ok: false, message: error.code === 'ESRCH' ? `No process with PID ${numeric}` : cleanMessage(error.message) };
      }
    }
    const processName = cleanMessage(name, 120);
    if (!processName) return { ok: false, message: 'A pid or process name is required' };
    const pkill = findExecutable('pkill');
    if (!pkill) return { ok: false, supported: false, message: 'pkill is not available on this machine' };
    try {
      const { stdout, stderr } = await execFileAsync(
        pkill,
        ['-x', force ? '-KILL' : '-TERM', '--', processName],
        { timeout: 15_000, encoding: 'utf8', windowsHide: true },
      );
      return { ok: true, message: cleanMessage(stdout || stderr || `Signal sent to ${processName}`) };
    } catch (error) {
      return { ok: false, message: cleanMessage(error.stderr || error.message) };
    }
  }

  async notify({ title = 'Arbiter', message = '' } = {}) {
    if (!this.tools.notify) {
      return {
        ok: false,
        supported: false,
        message: 'notify-send is not installed, so Arbiter cannot show desktop notifications',
      };
    }
    const now = Date.now();
    if (now - this.lastNotifyAt < 1_500) {
      return { ok: false, throttled: true, message: 'Notifications are throttled' };
    }
    this.lastNotifyAt = now;
    try {
      const child = spawn(
        this.tools.notify,
        [cleanMessage(title, 80), cleanMessage(message, 240)],
        { windowsHide: true, detached: true, stdio: 'ignore' },
      );
      // A headless session has no notification daemon; the spawn itself can
      // still succeed, so failures stay best-effort and are only logged.
      child.on('error', (error) => this.logger?.debug('notification failed', error));
      child.unref?.();
      return { ok: true, via: 'notify-send' };
    } catch (error) {
      this.logger?.debug('notification failed', error);
      return { ok: false, message: cleanMessage(error.message) };
    }
  }

  async openPath(target) {
    const value = String(target ?? '').trim();
    if (!value) return { ok: false, message: 'A path or URL is required' };
    if (!this.tools.open) {
      return { ok: false, supported: false, message: 'xdg-open is not installed, so Arbiter cannot open paths or URLs' };
    }
    const isUrl = /^(?:https?:\/\/|mailto:)/i.test(value);
    const resolved = isUrl ? value : path.resolve(value);
    if (!isUrl && !fs.existsSync(resolved)) {
      return { ok: false, message: `Path does not exist: ${resolved}` };
    }
    try {
      const child = spawn(this.tools.open, [resolved], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', (error) => this.logger?.debug('xdg-open failed', error));
      child.unref?.();
      return { ok: true, path: resolved, via: 'xdg-open' };
    } catch (error) {
      return { ok: false, message: cleanMessage(error.message) };
    }
  }

  async getSystemInfo() {
    const release = await readOsRelease();
    return {
      platform: 'linux',
      arch: process.arch,
      release: os.release(),
      kernel: os.release(),
      version: os.version(),
      distribution: release.PRETTY_NAME || release.NAME || null,
      distributionId: release.ID || null,
      distributionVersion: release.VERSION_ID || null,
      hostname: os.hostname(),
      user: os.userInfo().username,
      home: os.homedir(),
      dataDir: this.dataDir,
      pathSeparator: '/',
      cpus: os.cpus().length,
      totalMemory: os.totalmem(),
      freeMemory: os.freemem(),
      uptime: os.uptime(),
      node: process.version,
      bash: this.tools.bash,
      shell: this.tools.bash,
      powershell: this.pwshVersion,
      pwsh: this.pwshVersion,
      clipboard: this.tools.clipboard?.name || null,
      screenshot: this.tools.screenshot?.name || null,
      startup: this.startupMode,
      capabilities: this.capabilities,
    };
  }

  async processes({ filter = '', limit = 60 } = {}) {
    const needle = String(filter ?? '').trim().toLowerCase();
    const max = Math.max(1, Math.min(300, Number(limit) || 60));
    const bootMs = Date.now() - os.uptime() * 1_000;
    let entries = [];
    try {
      entries = await fs.promises.readdir('/proc', { withFileTypes: true });
    } catch (error) {
      this.logger?.debug('cannot read /proc', error);
      return { processes: [], total: 0 };
    }

    const pids = entries.filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name)).map((entry) => entry.name);
    const list = [];
    for (let i = 0; i < pids.length; i += 64) {
      const chunk = await Promise.all(pids.slice(i, i + 64).map(async (pid) => {
        try {
          const stat = parseProcStat(await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'));
          if (!stat || stat.state === 'Z') return null;
          return {
            pid: Number(pid),
            name: stat.name,
            ppid: stat.ppid,
            cpu: Math.round(((stat.utime + stat.stime) / CLOCK_TICKS) * 100) / 100,
            memory: stat.rssPages * PAGE_SIZE,
            startedAt: Math.round(bootMs + (stat.starttime / CLOCK_TICKS) * 1_000),
          };
        } catch {
          return null;
        }
      }));
      for (const item of chunk) if (item) list.push(item);
    }

    const filtered = needle ? list.filter((item) => item.name.toLowerCase().includes(needle)) : list;
    filtered.sort((a, b) => b.memory - a.memory || a.pid - b.pid);
    const processes = filtered.slice(0, max);
    return { processes, total: filtered.length };
  }

  async socketPidMap(inodes) {
    const wanted = new Set(inodes.filter(Boolean));
    const map = new Map();
    if (!wanted.size) return map;
    let pids = [];
    try {
      pids = (await fs.promises.readdir('/proc', { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
        .map((entry) => Number(entry.name));
    } catch {
      return map;
    }
    for (let i = 0; i < pids.length; i += 32) {
      await Promise.all(pids.slice(i, i + 32).map(async (pid) => {
        let fds = [];
        try {
          fds = await fs.promises.readdir(`/proc/${pid}/fd`);
        } catch {
          return;
        }
        await Promise.all(fds.map(async (fd) => {
          try {
            const link = await fs.promises.readlink(`/proc/${pid}/fd/${fd}`);
            const match = link.match(/^socket:\[(\d+)\]$/);
            if (match && wanted.has(match[1]) && !map.has(match[1])) map.set(match[1], pid);
          } catch {
            /* process exited or fd is unreadable */
          }
        }));
      }));
      if (map.size === wanted.size) break;
    }
    return map;
  }

  async ports() {
    const listening = [];
    for (const [file, family] of [['/proc/net/tcp', 'tcp'], ['/proc/net/tcp6', 'tcp6']]) {
      let raw = '';
      try {
        raw = await fs.promises.readFile(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split(/\r?\n/).slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 10) continue;
        if (fields[3] !== '0A') continue; // TCP_LISTEN
        const [addressHex, portHex] = (fields[1] || '').split(':');
        const port = parseInt(portHex, 16);
        if (!Number.isInteger(port)) continue;
        listening.push({
          address: family === 'tcp' ? ipv4FromHex(addressHex) : ipv6FromHex(addressHex),
          port,
          inode: fields[9],
          family,
        });
      }
    }

    const pidByInode = await this.socketPidMap(listening.map((entry) => entry.inode));
    const ports = listening
      .map((entry) => ({
        address: entry.address,
        port: entry.port,
        pid: pidByInode.get(entry.inode) ?? 'unknown',
        family: entry.family,
      }))
      .sort((a, b) => a.port - b.port || a.address.localeCompare(b.address));
    return { ports };
  }

  async gitStatus(cwd) {
    const dir = path.resolve(String(cwd ?? ''));
    const run = async (args) => {
      try {
        const { stdout } = await execFileAsync(
          this.tools.git || 'git',
          ['-C', dir, ...args],
          { cwd: dir, windowsHide: true, timeout: 12_000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
        );
        return { ok: true, text: stdout };
      } catch (error) {
        if (error.code === 'ENOENT') return { ok: false, missing: true, text: '' };
        return { ok: false, text: String(error.stdout || ''), error: String(error.stderr || error.message) };
      }
    };

    const top = await run(['rev-parse', '--show-toplevel']);
    if (!top.ok) {
      return {
        ok: false,
        cwd: dir,
        git: !top.missing,
        error: top.missing ? 'Git is not installed or not on PATH' : 'This folder is not a Git repository',
      };
    }
    const root = top.text.trim();
    const [status, diffStat, log, branch] = await Promise.all([
      run(['status', '--porcelain=v1', '--branch']),
      run(['diff', '--stat']),
      run(['log', '-n', '10', '--pretty=format:%h%x09%an%x09%ar%x09%s']),
      run(['branch', '--show-current']),
    ]);

    const changes = status.text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3) }));

    return {
      ok: true,
      cwd: dir,
      root,
      branch: branch.text.trim() || '(detached)',
      changes,
      diffStat: diffStat.text.trim(),
      log: log.text.split(/\r?\n/).filter(Boolean).map((line) => {
        const [hash, author, when, subject] = line.split('\t');
        return { hash, author, when, subject };
      }),
    };
  }

  async clipboardRead() {
    const tool = this.tools.clipboard?.read;
    if (!tool) {
      return {
        ok: false,
        supported: false,
        message: 'No clipboard tool found. Install wl-clipboard (Wayland), xclip, or xsel.',
      };
    }
    try {
      const { stdout } = await execFileAsync(tool.file, tool.args, {
        timeout: 10_000,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      const content = stdout.replace(/\r?\n$/, '');
      return {
        ok: true,
        content: content.slice(0, 200_000),
        bytes: content.length,
        truncated: content.length > 200_000,
      };
    } catch (error) {
      return { ok: false, message: cleanMessage(error.stderr || error.message) };
    }
  }

  async clipboardWrite(content) {
    const value = typeof content === 'string' ? content : String(content ?? '');
    if (value.length > 200_000) return { ok: false, message: 'Clipboard text is too large (max 200 KB)' };
    const tool = this.tools.clipboard?.write;
    if (!tool) {
      return {
        ok: false,
        supported: false,
        message: 'No clipboard tool found. Install wl-clipboard (Wayland), xclip, or xsel.',
      };
    }
    try {
      await runWithInput(tool.file, tool.args, value);
      return { ok: true, bytes: value.length, message: 'Clipboard updated' };
    } catch (error) {
      return { ok: false, message: cleanMessage(error.message) };
    }
  }

  async captureScreenshot({ target = null } = {}) {
    const tool = this.tools.screenshot;
    if (!tool) {
      return {
        ok: false,
        supported: false,
        message: 'No screenshot tool found. Install grim (Wayland), gnome-screenshot, ImageMagick (import), or scrot.',
      };
    }
    const file = target || pathJoin(this.config.tmpDir || os.tmpdir(), `screen-${Date.now()}.png`);
    try {
      await execFileAsync(tool.file, tool.args(file), {
        timeout: 20_000,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const stat = await fs.promises.stat(file);
      if (!stat.size) throw new Error('The screenshot tool produced an empty file');
      return {
        ok: true,
        path: file,
        size: stat.size,
        dimensions: await readPngSize(file),
        mime: 'image/png',
        via: tool.name,
      };
    } catch (error) {
      return { ok: false, message: cleanMessage(error.stderr || error.message) };
    }
  }

  async systemdEnabled() {
    if (!this.tools.systemctl) return false;
    try {
      const { stdout } = await execFileAsync(
        this.tools.systemctl,
        ['--user', 'is-enabled', 'arbiter.service'],
        { timeout: 4_000, encoding: 'utf8', windowsHide: true },
      );
      const state = stdout.trim().split(/\r?\n/)[0];
      return state === 'enabled' || state === 'enabled-runtime';
    } catch {
      return false;
    }
  }

  async getStartup() {
    try {
      if (this.startupMode === 'systemd') {
        const unit = this.systemdUnitPath;
        const exists = fs.existsSync(unit);
        return {
          enabled: exists ? await this.systemdEnabled() : false,
          command: exists ? this.startupCommand : null,
          supported: true,
          mode: 'systemd',
          unit,
        };
      }
      if (this.startupMode === 'autostart') {
        const file = this.autostartPath;
        let command = null;
        if (fs.existsSync(file)) {
          try {
            const raw = fs.readFileSync(file, 'utf8');
            const line = raw.split(/\r?\n/).find((entry) => entry.startsWith('Exec='));
            command = line ? line.slice(5).trim() : this.startupCommand;
          } catch {
            command = this.startupCommand;
          }
        }
        return {
          enabled: fs.existsSync(file),
          command,
          supported: true,
          mode: 'autostart',
          unit: file,
        };
      }
      return {
        enabled: false,
        command: null,
        supported: false,
        mode: null,
        message: 'No supported startup mechanism was found (neither systemd --user nor ~/.config/autostart is available)',
      };
    } catch (error) {
      this.logger?.debug('startup query failed', error);
      return { enabled: false, command: null, supported: false, mode: this.startupMode, message: cleanMessage(error.message) };
    }
  }

  async setStartup(enabled) {
    try {
      if (this.startupMode === 'systemd') return await this.setSystemdStartup(Boolean(enabled));
      if (this.startupMode === 'autostart') return await this.setAutostart(Boolean(enabled));
      return {
        enabled: false,
        command: null,
        supported: false,
        mode: null,
        message: 'No supported startup mechanism was found (neither systemd --user nor ~/.config/autostart is available)',
      };
    } catch (error) {
      this.logger?.debug('startup change failed', error);
      const state = await this.getStartup();
      return { ...state, supported: false, message: cleanMessage(error.message) };
    }
  }

  async setSystemdStartup(enabled) {
    const unit = this.systemdUnitPath;
    const messages = [];
    if (!enabled) {
      try {
        await execFileAsync(this.tools.systemctl, ['--user', 'disable', 'arbiter.service'], {
          timeout: 8_000,
          encoding: 'utf8',
          windowsHide: true,
        });
      } catch (error) {
        messages.push(cleanMessage(error.stderr || error.message));
      }
      try { fs.rmSync(unit, { force: true }); } catch { /* best effort */ }
      try {
        fs.rmSync(pathJoin(this.configHome, 'systemd', 'user', 'default.target.wants', 'arbiter.service'), { force: true });
      } catch { /* best effort */ }
      await this.daemonReload();
      const state = await this.getStartup();
      return messages.length ? { ...state, message: messages.join('; ') } : state;
    }

    const node = this.tools.node || process.execPath;
    const entry = pathJoin(this.rootDir || process.cwd(), 'src', 'index.js');
    const unitText = [
      '[Unit]',
      'Description=Arbiter local execution bridge',
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `ExecStart=${systemdQuote(node)} ${systemdQuote(entry)} --background`,
      `WorkingDirectory=${systemdQuote(this.rootDir || process.cwd())}`,
      'Restart=on-failure',
      'RestartSec=3',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    writeFileAtomic(unit, unitText, 0o600);
    await this.daemonReload();
    try {
      await execFileAsync(this.tools.systemctl, ['--user', 'enable', 'arbiter.service'], {
        timeout: 8_000,
        encoding: 'utf8',
        windowsHide: true,
      });
    } catch (error) {
      messages.push(cleanMessage(error.stderr || error.message));
    }
    const state = await this.getStartup();
    return messages.length ? { ...state, message: messages.join('; ') } : state;
  }

  async daemonReload() {
    if (!this.tools.systemctl) return;
    try {
      await execFileAsync(this.tools.systemctl, ['--user', 'daemon-reload'], {
        timeout: 8_000,
        encoding: 'utf8',
        windowsHide: true,
      });
    } catch {
      /* the unit is still written; getStartup reports the honest state */
    }
  }

  async setAutostart(enabled) {
    const file = this.autostartPath;
    if (!enabled) {
      try { fs.rmSync(file, { force: true }); } catch { /* already absent */ }
      return this.getStartup();
    }
    const node = this.tools.node || process.execPath;
    const entry = pathJoin(this.rootDir || process.cwd(), 'src', 'index.js');
    const desktop = [
      '[Desktop Entry]',
      'Type=Application',
      'Version=1.0',
      'Name=Arbiter',
      'Comment=Human-approved local execution bridge',
      `Exec=${desktopQuote(node)} ${desktopQuote(entry)} --background`,
      `Path=${this.rootDir || process.cwd()}`,
      'Terminal=false',
      'X-GNOME-Autostart-enabled=true',
      'NoDisplay=true',
      '',
    ].join('\n');
    writeFileAtomic(file, desktop, 0o600);
    return this.getStartup();
  }

  async dispose() {}
}

export default LinuxAdapter;
