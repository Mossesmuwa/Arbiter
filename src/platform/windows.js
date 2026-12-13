import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { PlatformAdapter } from './adapter.js';

const execFileAsync = promisify(execFile);

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'Arbiter';

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function encodedPowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function cleanMessage(value, max = 220) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

export class WindowsAdapter extends PlatformAdapter {
  constructor({ config, logger, rootDir }) {
    super();
    this.config = config;
    this.logger = logger;
    this.rootDir = rootDir;
    this.tools = { powershell: null, pwsh: null, cmd: null, node: process.execPath, python: null, py: null };
    this.powershellVersion = null;
    this.lastNotifyAt = 0;
  }

  get id() { return 'win32'; }
  get name() { return 'Windows'; }

  get preferredRuntimes() { return ['powershell', 'pwsh', 'cmd', 'node', 'python']; }

  get capabilities() {
    const list = ['http', 'files', 'mcp', 'notifications', 'startup'];
    for (const runtime of ['powershell', 'pwsh', 'cmd', 'node', 'python']) {
      if (this.tools[runtime]) list.unshift(runtime);
    }
    return [...new Set(list)];
  }

  async init() {
    if (process.platform !== 'win32') {
      throw new Error('WindowsAdapter can only run on Windows');
    }
    const lookups = [
      ['powershell', 'powershell.exe'],
      ['pwsh', 'pwsh.exe'],
      ['cmd', 'cmd.exe'],
      ['python', 'python.exe'],
      ['py', 'py.exe'],
    ];
    await Promise.all(lookups.map(async ([key, exe]) => {
      this.tools[key] = await this.where(exe);
    }));
    this.tools.node = process.execPath || (await this.where('node.exe'));
    this.powershellVersion = await this.readPowerShellVersion();
    this.logger?.debug('platform ready', {
      powershell: this.tools.powershell,
      pwsh: this.tools.pwsh,
      python: this.tools.python,
      node: this.tools.node,
      version: this.powershellVersion,
    });
    return this;
  }

  async where(exe) {
    try {
      const { stdout } = await execFileAsync('where.exe', [exe], {
        windowsHide: true,
        timeout: 5_000,
        encoding: 'utf8',
      });
      const first = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      return first || null;
    } catch {
      return null;
    }
  }

  async readPowerShellVersion() {
    if (!this.tools.powershell) return null;
    try {
      const { stdout } = await execFileAsync(
        this.tools.powershell,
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
      case 'powershell':
        return { exe: this.tools.powershell || 'powershell.exe', kind: 'ps' };
      case 'pwsh':
        if (!this.tools.pwsh) throw new Error('PowerShell 7 (pwsh) is not installed');
        return { exe: this.tools.pwsh, kind: 'ps' };
      case 'cmd':
        return { exe: this.tools.cmd || 'cmd.exe', kind: 'cmd' };
      case 'node':
        return { exe: this.tools.node || process.execPath, kind: 'node' };
      case 'python': {
        if (this.tools.python) return { exe: this.tools.python, kind: 'python', prefix: [] };
        if (this.tools.py) return { exe: this.tools.py, kind: 'python', prefix: ['-3'] };
        throw new Error('Python is not installed or not on PATH');
      }
      default:
        throw new Error(`Unsupported runtime: ${runtime}`);
    }
  }

  buildSpawn(runtime, command, { cwd }) {
    const tool = this.getRuntime(runtime);
    const tempDir = fs.mkdtempSync(path.join(this.config.tmpDir, 'run-'));
    const cleanup = () => {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    };

    try {
      if (tool.kind === 'ps') {
        const scriptPath = path.join(tempDir, 'command.ps1');
        const wrapperPath = path.join(tempDir, 'run.ps1');
        // UTF-8 BOM makes Windows PowerShell 5.1 read non-ASCII correctly.
        fs.writeFileSync(scriptPath, `\uFEFF${command}\r\n`, 'utf8');
        const wrapper = [
          "$ErrorActionPreference = 'Continue'",
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          '$OutputEncoding = [System.Text.Encoding]::UTF8',
          "$ProgressPreference = 'SilentlyContinue'",
          'try {',
          `  & ${psSingleQuote(scriptPath)}`,
          '} catch {',
          '  Write-Error $_',
          '  exit 1',
          '}',
          'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
          '',
        ].join('\r\n');
        fs.writeFileSync(wrapperPath, `\uFEFF${wrapper}`, 'utf8');
        return {
          file: tool.exe,
          args: [
            '-NoLogo', '-NoProfile', '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-File', wrapperPath,
          ],
          cleanup,
        };
      }

      if (tool.kind === 'cmd') {
        const scriptPath = path.join(tempDir, 'command.cmd');
        fs.writeFileSync(scriptPath, `@echo off\r\nchcp 65001 >nul\r\n${command}\r\n`, 'utf8');
        return { file: tool.exe, args: ['/d', '/s', '/c', `"${scriptPath}"`], cleanup };
      }

      if (tool.kind === 'node') {
        if (command.length <= 12_000 && !command.includes('\u0000')) {
          return { file: tool.exe, args: ['-e', command], cleanup };
        }
        const scriptPath = path.join(tempDir, 'command.cjs');
        fs.writeFileSync(scriptPath, command, 'utf8');
        return { file: tool.exe, args: [scriptPath], cleanup };
      }

      // Python
      const prefix = tool.prefix || [];
      if (command.length <= 12_000 && !command.includes('\u0000')) {
        return { file: tool.exe, args: [...prefix, '-u', '-c', command], cleanup };
      }
      const scriptPath = path.join(tempDir, 'command.py');
      fs.writeFileSync(scriptPath, command, 'utf8');
      return { file: tool.exe, args: [...prefix, '-u', scriptPath], cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  buildPersistent(runtime, { cwd }) {
    const tool = this.getRuntime(runtime);
    if (tool.kind === 'ps') {
      return {
        file: tool.exe,
        args: [
          '-NoLogo', '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-Command', '-',
        ],
      };
    }
    if (tool.kind === 'cmd') {
      return { file: tool.exe, args: ['/Q', '/K'], cwd };
    }
    if (tool.kind === 'node') {
      return { file: tool.exe, args: ['-i'] };
    }
    const prefix = tool.prefix || [];
    return { file: tool.exe, args: [...prefix, '-u', '-i'] };
  }

  spawnOptions(cwd, { stdin = false } = {}) {
    const env = { ...process.env };
    delete env.ARBITER_TOKEN;
    delete env.ARBITER_HOME;
    env.PYTHONUNBUFFERED = '1';
    env.PYTHONIOENCODING = 'utf-8';
    env.POWERSHELL_TELEMETRY_OPTOUT = '1';
    env.TERM = env.TERM || 'dumb';
    return {
      cwd,
      env,
      windowsHide: true,
      detached: false,
      stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    };
  }

  killTree(pid, child) {
    if (pid) {
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {
          try { child?.kill('SIGKILL'); } catch { /* ignore */ }
        });
        killer.unref?.();
      } catch {
        try { child?.kill('SIGKILL'); } catch { /* ignore */ }
      }
    } else {
      try { child?.kill('SIGKILL'); } catch { /* ignore */ }
    }
    // Fallback if taskkill is slow or the pid is already gone.
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL'); } catch { /* ignore */ }
    }, 2_000);
    timer.unref?.();
  }

  async notify({ title = 'Arbiter', message = '' } = {}) {
    const now = Date.now();
    // Best-effort throttle: avoid toast storms from rapid output.
    if (now - this.lastNotifyAt < 1_500) return false;
    this.lastNotifyAt = now;
    const safeTitle = cleanMessage(title, 80);
    const safeMessage = cleanMessage(message, 240);
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$title = ${psSingleQuote(safeTitle)}
$message = ${psSingleQuote(safeMessage)}
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $texts = $template.GetElementsByTagName('text')
  $texts.Item(0).AppendChild($template.CreateTextNode($title)) | Out-Null
  $texts.Item(1).AppendChild($template.CreateTextNode($message)) | Out-Null
  $toast = [Windows.UI.Notifications.ToastNotification]::new($template)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Arbiter').Show($toast)
  exit 0
} catch {}
try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $icon = New-Object System.Windows.Forms.NotifyIcon
  $icon.Icon = [System.Drawing.SystemIcons]::Information
  $icon.Visible = $true
  $icon.ShowBalloonTip(5000, $title, $message, [System.Windows.Forms.ToolTipIcon]::Info)
  Start-Sleep -Seconds 5
  $icon.Dispose()
} catch {}
`.trim();
    try {
      const child = spawn(
        this.tools.powershell || 'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedPowerShell(script)],
        { windowsHide: true, detached: true, stdio: 'ignore' },
      );
      child.unref?.();
      return true;
    } catch (error) {
      this.logger?.debug('notification failed', error);
      return false;
    }
  }

  async openPath(target) {
    const resolved = path.resolve(target);
    const child = spawn('explorer.exe', [resolved], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    child.unref?.();
    return { ok: true, path: resolved };
  }

  async getSystemInfo() {
    const osInfo = {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      version: os.version(),
      hostname: os.hostname(),
      user: os.userInfo().username,
      home: os.homedir(),
      cpus: os.cpus().length,
      totalMemory: os.totalmem(),
      freeMemory: os.freemem(),
      uptime: os.uptime(),
      node: process.version,
      powershell: this.powershellVersion,
      capabilities: this.capabilities,
    };
    return osInfo;
  }

  async getStartup() {
    try {
      const { stdout } = await execFileAsync('reg.exe', ['query', RUN_KEY, '/v', RUN_VALUE], {
        windowsHide: true,
        timeout: 5_000,
        encoding: 'utf8',
      });
      const line = stdout.split(/\r?\n/).find((entry) => entry.includes(RUN_VALUE));
      const command = line ? line.split(/\s{2,}/).filter(Boolean).pop() : null;
      return { enabled: true, command: command || null };
    } catch (error) {
      if (error.code === 1) return { enabled: false, command: null };
      this.logger?.debug('startup query failed', error);
      return { enabled: false, command: null };
    }
  }

  async setStartup(enabled) {
    if (!enabled) {
      try {
        await execFileAsync('reg.exe', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], {
          windowsHide: true,
          timeout: 5_000,
        });
      } catch {
        /* already absent */
      }
      return this.getStartup();
    }

    this.ensureStartupLauncher();
    const command = `wscript.exe "${this.config.startupLauncherPath}"`;
    await execFileAsync(
      'reg.exe',
      ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'],
      { windowsHide: true, timeout: 5_000 },
    );
    return this.getStartup();
  }

  ensureStartupLauncher() {
    const nodePath = this.tools.node || process.execPath;
    const entry = path.join(this.rootDir, 'src', 'index.js');
    const vbs = [
      'Set sh = CreateObject("WScript.Shell")',
      `sh.CurrentDirectory = "${path.dirname(entry).replace(/"/g, '""')}"`,
      `sh.Run """${nodePath}"" ""${entry}"" --background", 0, False`,
      '',
    ].join('\r\n');
    fs.mkdirSync(path.dirname(this.config.startupLauncherPath), { recursive: true });
    fs.writeFileSync(this.config.startupLauncherPath, vbs, 'utf8');
    return this.config.startupLauncherPath;
  }

  async dispose() {}
}
