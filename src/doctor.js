import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * `arbiter doctor`: a read-only health check that tells a new user, in plain
 * words, what is working and what to do next. It never starts the service,
 * never modifies your settings and never prints the pairing token. (Like any
 * Arbiter command it creates the data directory and a token on first use.)
 */

const MIN_NODE = [20, 11];

export function nodeIsSupported(version = process.versions.node) {
  const [major, minor] = String(version).split('.').map((part) => Number(part) || 0);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

async function probeHealth(port, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return { reachable: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    if (!response.ok) return { reachable: false, status: response.status };
    return { reachable: true, body: await response.json().catch(() => ({})) };
  } catch {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

function findExtensionFiles(rootDir) {
  const dist = path.join(rootDir, 'dist');
  const xpi = path.join(dist, 'arbiter-extension.xpi');
  const chromium = path.join(dist, 'chromium');
  return {
    xpi: fs.existsSync(xpi) ? xpi : null,
    chromium: fs.existsSync(path.join(chromium, 'manifest.json')) ? chromium : null,
  };
}

function startupState(platformName) {
  if (platformName !== 'linux') return null;
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  if (fs.existsSync(path.join(configHome, 'systemd', 'user', 'arbiter.service'))) return 'systemd user service';
  if (fs.existsSync(path.join(configHome, 'autostart', 'arbiter.desktop'))) return 'XDG autostart entry';
  return null;
}

/**
 * Run every check and return structured results. Pure enough to unit-test:
 * everything environmental is injectable.
 */
export async function collectDoctorReport({
  config,
  platform,
  rootDir,
  appVersion,
  platformName = process.platform,
  nodeVersion = process.versions.node,
  fetchImpl,
} = {}) {
  const checks = [];
  const add = (level, title, detail = '', fix = '') => checks.push({ level, title, detail, fix });

  add('info', `Arbiter ${appVersion}`, `${platformName} ${os.release()} · ${os.hostname()}`);

  if (nodeIsSupported(nodeVersion)) {
    add('ok', `Node.js ${nodeVersion}`);
  } else {
    add('fail', `Node.js ${nodeVersion} is too old`, `Arbiter needs ${MIN_NODE.join('.')} or newer.`, 'Install a current Node.js LTS: https://nodejs.org');
  }

  const runtimes = platform ? [...platform.capabilities].filter((c) => ['bash', 'powershell', 'pwsh', 'cmd', 'node', 'python'].includes(c)) : [];
  const defaultRuntime = platform?.defaultRuntime;
  if (defaultRuntime && runtimes.includes(defaultRuntime)) {
    add('ok', `Default shell: ${defaultRuntime}`, `Available runtimes: ${runtimes.join(', ')}`);
  } else if (runtimes.length > 0) {
    add('warn', 'Default shell is not installed', `Available runtimes: ${runtimes.join(', ')}`,
      platformName === 'linux' ? 'Install bash (it ships with almost every distribution).' : 'Install PowerShell.');
  } else {
    add('fail', 'No command runtime found', 'Arbiter cannot run commands without a shell.',
      platformName === 'linux' ? 'Install bash: sudo apt install bash' : 'Install PowerShell.');
  }

  if (config) {
    add('ok', 'Configuration', config.configPath);
    add(config.token ? 'ok' : 'fail', config.token ? 'Pairing token exists' : 'No pairing token',
      config.token ? 'Print it with: arbiter --print-token' : '', config.token ? '' : 'Start Arbiter once to create it.');
    const roots = config.allowedRoots || [];
    if (roots.length === 0) {
      add('warn', 'No allowed folders yet', 'The AI cannot read or run anything until you allow a project folder.',
        'Open the control panel > Settings > Allowed roots and add your project folder.');
    } else {
      const missing = roots.filter((root) => !fs.existsSync(root));
      add(missing.length ? 'warn' : 'ok', `${roots.length} allowed folder${roots.length === 1 ? '' : 's'}`,
        missing.length ? `Missing on disk: ${missing.join(', ')}` : roots.join(', '));
    }
    add('info', `Default access mode: ${config.defaultAccess || 'ask'}`, 'Used by MCP clients and scripts that send no mode.');

    const health = await probeHealth(config.port, fetchImpl);
    if (health.reachable) {
      add('ok', `Service is running on 127.0.0.1:${config.port}`, `Control panel: http://127.0.0.1:${config.port}/`);
    } else {
      add('warn', `Service is not running on port ${config.port}`, '',
        platformName === 'linux' ? 'Start it with: arbiter   (or: arbiter --background)' : 'Start it from the Start Menu, or: node src/index.js');
    }
  }

  const ext = findExtensionFiles(rootDir);
  if (ext.xpi || ext.chromium) {
    if (ext.xpi) add('ok', 'Firefox add-on is built', `${ext.xpi}\nInstall: about:addons > gear > Install Add-on From File`);
    if (ext.chromium) add('ok', 'Chromium extension is built', `${ext.chromium}\nInstall: chrome://extensions > Developer mode > Load unpacked`);
  } else {
    add('warn', 'Browser extension is not built yet', '', 'Run: npm run build:extension   (inside the Arbiter folder)');
  }

  const startup = startupState(platformName);
  if (platformName === 'linux') {
    add(startup ? 'ok' : 'info', startup ? `Starts at login (${startup})` : 'Does not start at login',
      '', startup ? '' : 'Enable it by re-running the installer with --startup.');
  }

  return checks;
}

const SYMBOLS = { ok: '✓', warn: '!', fail: '✗', info: '·' };

export function formatDoctorReport(checks, { color = false } = {}) {
  const paint = (level, text) => {
    if (!color) return text;
    const code = { ok: 32, warn: 33, fail: 31, info: 2 }[level];
    return `\u001b[${code}m${text}\u001b[0m`;
  };
  const lines = ['Arbiter doctor', ''];
  for (const check of checks) {
    lines.push(`${paint(check.level, SYMBOLS[check.level])} ${check.title}`);
    if (check.detail) for (const line of String(check.detail).split('\n')) lines.push(`    ${line}`);
    if (check.fix) lines.push(`    → ${check.fix}`);
  }
  const fails = checks.filter((c) => c.level === 'fail').length;
  const warns = checks.filter((c) => c.level === 'warn').length;
  lines.push('');
  if (fails) lines.push(`${fails} problem${fails === 1 ? '' : 's'} to fix before Arbiter will work.`);
  else if (warns) lines.push(`Arbiter can run. ${warns} thing${warns === 1 ? '' : 's'} to finish setting up (marked !).`);
  else lines.push('Everything looks good.');
  return lines.join('\n');
}

export function doctorExitCode(checks) {
  return checks.some((c) => c.level === 'fail') ? 1 : 0;
}
