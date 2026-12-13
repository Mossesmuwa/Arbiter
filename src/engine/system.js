import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function text(value, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

function toArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * Read-only machine inspection plus a small set of sensitive actions
 * (screenshots, clipboard, process termination). Everything that can leak
 * data or change state is approval-gated.
 */
export class SystemService {
  constructor({ config, platform, engine, logger, audit }) {
    this.config = config;
    this.platform = platform;
    this.engine = engine;
    this.logger = logger;
    this.audit = audit;
  }

  async ps(script, { timeout = 15_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
    const exe = this.platform.tools?.powershell || 'powershell.exe';
    const env = { ...process.env };
    delete env.ARBITER_TOKEN;
    delete env.ARBITER_HOME;
    const { stdout } = await execFileAsync(
      exe,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout, encoding: 'utf8', maxBuffer, env },
    );
    return stdout;
  }

  /**
   * Adapters may implement native inspection helpers (Linux does). Windows
   * keeps using its existing PowerShell probes, so its behaviour is unchanged.
   */
  supports(name) {
    return typeof this.platform?.[name] === 'function';
  }

  async psJson(script, options = {}) {
    const stdout = await this.ps(script, options);
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  async git(input) {
    let cwd;
    try {
      cwd = this.engine.resolveCwd(input);
    } catch (error) {
      return { ok: false, error: error.message };
    }

    if (this.supports('gitStatus')) {
      try {
        return await this.platform.gitStatus(cwd);
      } catch (error) {
        return { ok: false, cwd, error: error.message };
      }
    }

    const run = async (args) => {
      try {
        const { stdout } = await execFileAsync('git.exe', args, {
          cwd,
          windowsHide: true,
          timeout: 12_000,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
        });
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
        cwd,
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
      cwd,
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

  async processes({ filter = '', limit = 60 } = {}) {
    if (this.supports('processes')) {
      try {
        return await this.platform.processes({ filter, limit });
      } catch (error) {
        this.logger?.debug('process listing failed', error);
        return { processes: [], total: 0 };
      }
    }
    const data = await this.psJson(
      'Get-Process | Select-Object Id,ProcessName,CPU,WorkingSet64,StartTime | ConvertTo-Json -Compress',
      { timeout: 15_000 },
    );
    const needle = text(filter, 120).toLowerCase();
    const list = toArray(data)
      .map((entry) => ({
        pid: Number(entry.Id),
        name: String(entry.ProcessName || ''),
        cpu: Number(entry.CPU) || 0,
        memory: Number(entry.WorkingSet64) || 0,
        startedAt: entry.StartTime ? Date.parse(entry.StartTime) || null : null,
      }))
      .filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
      .sort((a, b) => b.memory - a.memory)
      .slice(0, Math.max(1, Math.min(300, Number(limit) || 60)));
    return { processes: list, total: list.length };
  }

  async ports() {
    if (this.supports('ports')) {
      try {
        return await this.platform.ports();
      } catch (error) {
        this.logger?.debug('port listing failed', error);
        return { ports: [] };
      }
    }
    const data = await this.psJson(
      'Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress',
      { timeout: 15_000 },
    );
    const ports = toArray(data)
      .map((entry) => ({
        address: String(entry.LocalAddress || ''),
        port: Number(entry.LocalPort),
        pid: Number(entry.OwningProcess),
      }))
      .sort((a, b) => a.port - b.port);
    return { ports };
  }

  async killProcess({ pid = null, name = '', force = true } = {}, { opId = null, source = {}, access } = {}) {
    const numericPid = Number(pid);
    const processName = text(name, 120);
    if (!Number.isInteger(numericPid) && !processName) {
      return { ok: false, message: 'A pid or process name is required' };
    }
    if (numericPid === process.pid) {
      return { ok: false, message: 'Refusing to terminate the Arbiter service' };
    }
    const label = Number.isInteger(numericPid) ? `PID ${numericPid}` : processName;
    const displayCommand = process.platform === 'win32'
      ? `taskkill ${Number.isInteger(numericPid) ? `/PID ${numericPid}` : `/IM ${processName}`}`
      : `kill -${force ? 'KILL' : 'TERM'} ${label}`;
    const decision = await this.engine.requestApproval({
      requestId: opId,
      kind: 'process',
      title: 'Terminate process',
      path: label,
      command: displayCommand,
      risk: {
        level: 'high',
        score: 70,
        readOnly: false,
        reasons: ['Terminates a running process and its children'],
        tags: ['process'],
      },
      source,
      access,
    });
    if (decision.decision !== 'approve') {
      return { ok: false, denied: true, message: decision.note || 'Denied by user', decision: decision.decision };
    }

    if (this.supports('killProcess')) {
      try {
        const result = await this.platform.killProcess({ pid: Number.isInteger(numericPid) ? numericPid : null, name: processName, force });
        this.audit.append({
          event: 'process.killed',
          history: true,
          id: opId,
          kind: 'process',
          title: 'Terminate process',
          command: label,
          status: result.ok ? 'success' : 'failed',
          decision: 'approved',
          by: decision.by,
          output: result.message || '',
        });
        return result;
      } catch (error) {
        return { ok: false, message: error.message };
      }
    }

    const args = Number.isInteger(numericPid)
      ? ['/PID', String(numericPid), '/T']
      : ['/IM', processName, '/T'];
    if (force) args.push('/F');
    try {
      const { stdout, stderr } = await execFileAsync('taskkill.exe', args, {
        windowsHide: true,
        timeout: 15_000,
        encoding: 'utf8',
      });
      this.audit.append({
        event: 'process.killed',
        history: true,
        id: opId,
        kind: 'process',
        title: 'Terminate process',
        command: `taskkill ${args.join(' ')}`,
        status: 'success',
        decision: 'approved',
        by: decision.by,
        output: stdout.trim() || stderr.trim(),
      });
      return { ok: true, message: stdout.trim() || stderr.trim() || 'Process terminated' };
    } catch (error) {
      return { ok: false, message: String(error.stderr || error.message) };
    }
  }

  async screenshot({ opId = null, source = {}, access, allScreens = true } = {}) {
    const decision = await this.engine.requestApproval({
      requestId: opId,
      kind: 'screenshot',
      title: 'Capture the screen',
      path: 'Screen',
      risk: {
        level: 'medium',
        score: 52,
        readOnly: false,
        reasons: ['Captures everything visible on the screen'],
        tags: ['privacy', 'screenshot'],
      },
      source,
      access,
    });
    if (decision.decision !== 'approve') {
      return { ok: false, denied: true, message: decision.note || 'Denied by user', decision: decision.decision };
    }

    const target = path.join(this.config.tmpDir, `screen-${Date.now()}.png`);
    const bounds = allScreens
      ? '[System.Windows.Forms.SystemInformation]::VirtualScreen'
      : '[System.Windows.Forms.Screen]::PrimaryScreen.Bounds';
    const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = ${bounds}
$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bitmap.Save(${psSingleQuote(target)}, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
Write-Output "$($bounds.Width)x$($bounds.Height)"
`.trim();
    try {
      let size;
      if (this.supports('captureScreenshot')) {
        const shot = await this.platform.captureScreenshot({ target });
        if (!shot.ok) return shot;
        size = shot.dimensions || '';
      } else {
        size = (await this.ps(script, { timeout: 20_000 })).trim();
      }
      const buffer = await fs.promises.readFile(target);
      this.audit.append({
        event: 'screen.captured',
        id: opId,
        kind: 'screenshot',
        title: 'Capture the screen',
        path: target,
        status: 'success',
        decision: 'approved',
        by: decision.by,
        bytes: buffer.length,
        source,
      });
      return {
        ok: true,
        path: target,
        size: buffer.length,
        dimensions: size,
        mime: 'image/png',
        base64: buffer.toString('base64'),
      };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  async clipboardRead({ opId = null, source = {}, access } = {}) {
    const decision = await this.engine.requestApproval({
      requestId: opId,
      kind: 'clipboard_read',
      title: 'Read the clipboard',
      path: 'Clipboard',
      risk: {
        level: 'high',
        score: 65,
        readOnly: true,
        reasons: ['The clipboard may contain passwords or private data'],
        tags: ['privacy', 'clipboard'],
      },
      source,
      access,
    });
    if (decision.decision !== 'approve') {
      return { ok: false, denied: true, message: decision.note || 'Denied by user', decision: decision.decision };
    }
    try {
      const content = this.supports('clipboardRead')
        ? await this.platform.clipboardRead()
        : { ok: true, content: (await this.ps('Get-Clipboard -Raw', { timeout: 10_000 })).replace(/\r?\n$/, '') };
      if (!content.ok) return content;
      const trimmed = String(content.content ?? '').replace(/\r?\n$/, '');
      this.audit.append({ event: 'clipboard.read', kind: 'clipboard', title: 'Read clipboard', bytes: trimmed.length, status: 'success', by: decision.by });
      return { ok: true, content: trimmed.slice(0, 200_000), bytes: trimmed.length, truncated: trimmed.length > 200_000 };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  async clipboardWrite(content, { opId = null, source = {}, access } = {}) {
    const value = typeof content === 'string' ? content : String(content ?? '');
    if (value.length > 200_000) return { ok: false, message: 'Clipboard text is too large (max 200 KB)' };
    const decision = await this.engine.requestApproval({
      requestId: opId,
      kind: 'clipboard_write',
      title: 'Write to the clipboard',
      path: 'Clipboard',
      bytes: Buffer.byteLength(value, 'utf8'),
      risk: {
        level: 'medium',
        score: 40,
        readOnly: false,
        reasons: ['Replaces the current clipboard contents'],
        tags: ['clipboard'],
      },
      source,
      access,
    });
    if (decision.decision !== 'approve') {
      return { ok: false, denied: true, message: decision.note || 'Denied by user', decision: decision.decision };
    }
    try {
      if (this.supports('clipboardWrite')) {
        const result = await this.platform.clipboardWrite(value);
        if (!result.ok) return result;
        this.audit.append({ event: 'clipboard.written', kind: 'clipboard', title: 'Write clipboard', bytes: value.length, status: 'success', by: decision.by });
        return result;
      }
      const temp = path.join(this.config.tmpDir, `clipboard-${Date.now()}.txt`);
      await fs.promises.writeFile(temp, value, 'utf8');
      await this.ps(`Set-Clipboard -Value (Get-Content -Raw -LiteralPath ${psSingleQuote(temp)})`, { timeout: 10_000 });
      await fs.promises.rm(temp, { force: true });
      this.audit.append({ event: 'clipboard.written', kind: 'clipboard', title: 'Write clipboard', bytes: value.length, status: 'success', by: decision.by });
      return { ok: true, bytes: value.length, message: 'Clipboard updated' };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  async open(target, { opId = null, source = {}, access } = {}) {
    const value = text(target, 2_048);
    if (!value) return { ok: false, message: 'A path or URL is required' };
    const isUrl = /^https?:\/\//i.test(value);
    const decision = await this.engine.requestApproval({
      requestId: opId,
      kind: isUrl ? 'open_url' : 'open_path',
      title: isUrl ? 'Open a URL' : 'Open a file or folder',
      path: value,
      risk: {
        level: 'medium',
        score: 35,
        readOnly: true,
        reasons: [isUrl ? 'Opens a website in the default browser' : 'Opens a path with its default app'],
        tags: ['open'],
      },
      source,
      access,
    });
    if (decision.decision !== 'approve') {
      return { ok: false, denied: true, message: decision.note || 'Denied by user', decision: decision.decision };
    }
    try {
      if (process.platform !== 'win32' && this.supports('openPath')) {
        const result = await this.platform.openPath(value);
        if (!result.ok) return result;
        this.audit.append({
          event: isUrl ? 'url.opened' : 'path.opened',
          kind: 'system',
          title: isUrl ? 'Open URL' : 'Open path',
          path: value,
          status: 'success',
          by: decision.by,
        });
        return { ok: true, message: 'Opened', target: value };
      }
      // explorer.exe takes the target as a single argv entry, so no shell
      // re-parses it. URLs open in the default browser, paths in the default app.
      const child = spawn('explorer.exe', [value], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      this.audit.append({
        event: isUrl ? 'url.opened' : 'path.opened',
        kind: 'system',
        title: isUrl ? 'Open URL' : 'Open path',
        path: value,
        status: 'success',
        by: decision.by,
      });
      return { ok: true, message: 'Opened', target: value };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }
}
