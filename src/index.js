#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { APP_NAME, APP_VERSION, PROTOCOL_VERSION, Config, ROOT_DIR } from './config.js';
import { createLogger } from './logger.js';
import { AuditLog } from './engine/audit.js';
import { ExecutionEngine } from './engine/engine.js';
import { FileService } from './engine/files.js';
import { SystemService } from './engine/system.js';
import { createPlatformAdapter } from './platform/factory.js';
import { collectDoctorReport, formatDoctorReport, doctorExitCode } from './doctor.js';
import { createHttpServer } from './server/http.js';
import { createWsServer } from './server/ws.js';

function parseArgs(argv) {
  const args = {
    port: undefined,
    dataDir: undefined,
    background: false,
    notifications: undefined,
    open: false,
    printToken: false,
    doctor: false,
    version: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') {
      args.port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      args.port = Number(arg.slice(7));
    } else if (arg === '--data-dir') {
      args.dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      args.dataDir = arg.slice(11);
    } else if (arg === '--background' || arg === '-b') {
      args.background = true;
    } else if (arg === '--no-notify') {
      args.notifications = false;
    } else if (arg === '--open') {
      args.open = true;
    } else if (arg === '--print-token') {
      args.printToken = true;
    } else if (arg === 'doctor' || arg === '--doctor') {
      args.doctor = true;
    } else if (arg === '--version' || arg === '-v') {
      args.version = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    }
  }
  return args;
}

function help() {
  return [
    `Arbiter ${APP_VERSION} - ${PROTOCOL_VERSION}`,
    '',
    'Usage: arbiter [doctor] [options]      (from a checkout: node src/index.js)',
    '',
    'Commands:',
    '  doctor               Check Node, shell, config, service and extension; print what to fix',
    '',
    'Options:',
    '  -p, --port <n>       Port for the local service (default 17373)',
    '      --data-dir <p>   Override the data directory (default ~/.arbiter; Windows: %USERPROFILE%\\.arbiter)',
    '  -b, --background     Run as a background service (no console UI)',
    '      --no-notify      Disable native notifications',
    '      --open           Open the control panel in the default browser',
    '      --print-token    Print the pairing token and exit',
    '  -v, --version        Print the version and exit',
    '  -h, --help           Show this help',
    '',
    'The service binds to 127.0.0.1 only. Pair the Firefox extension from the control panel.',
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${help()}\n`);
    return;
  }
  if (args.version) {
    process.stdout.write(`arbiter ${APP_VERSION}\n`);
    return;
  }

  const config = new Config({ dataDir: args.dataDir || undefined });
  config.load();
  if (args.port !== undefined) {
    if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
      throw new Error(`Invalid port: ${args.port}`);
    }
    config.applyOverrides({ port: args.port });
  }
  if (args.notifications === false) config.applyOverrides({ notifications: false });

  if (args.doctor) {
    const noop = () => {};
    const quiet = { debug: noop, info: noop, warn: noop, error: noop, child: () => quiet };
    const platform = createPlatformAdapter({ config, logger: quiet, rootDir: ROOT_DIR });
    await platform.init();
    const checks = await collectDoctorReport({ config, platform, rootDir: ROOT_DIR, appVersion: APP_VERSION });
    process.stdout.write(`${formatDoctorReport(checks, { color: Boolean(process.stdout.isTTY) })}\n`);
    process.exitCode = doctorExitCode(checks);
    return;
  }

  if (args.printToken) {
    process.stdout.write(`${config.token}\n`);
    return;
  }

  const logger = createLogger({
    name: APP_NAME,
    file: config.logPath,
    level: process.env.ARBITER_LOG_LEVEL || (args.background ? 'info' : 'debug'),
  });
  const audit = new AuditLog(config.auditPath, { logger, redact: config.redactAudit });
  const platform = createPlatformAdapter({ config, logger, rootDir: ROOT_DIR });
  await platform.init();
  const engine = new ExecutionEngine({ config, platform, logger, audit });
  const files = new FileService({ config, platform, engine, logger, audit });
  const system = new SystemService({ config, platform, engine, logger, audit });

  let actualPort = 0;
  let httpServer;
  let wsServer;
  let runnerServer;
  let stopping = false;

  const removePid = () => {
    try {
      const current = fs.readFileSync(config.pidPath, 'utf8').trim();
      if (current === String(process.pid)) fs.rmSync(config.pidPath, { force: true });
    } catch {
      /* no pid file */
    }
  };

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info(`shutting down (${signal})`);
    try { wsServer?.close(); } catch { /* ignore */ }
    try { await runnerServer?.close(); } catch (error) { logger.warn('runner shutdown failed', error); }
    try { await engine.shutdown(); } catch (error) { logger.warn('engine shutdown failed', error); }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_500);
      timer.unref?.();
      try {
        httpServer?.close(() => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    removePid();
    process.exit(0);
  };

  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('uncaughtException', (error) => {
    logger.error('uncaught exception', error);
    shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (error) => {
    logger.error('unhandled rejection', error);
    shutdown('unhandledRejection');
  });
  process.on('exit', removePid);

  httpServer = createHttpServer({
    config,
    engine,
    files,
    adapter: platform,
    logger,
    getPort: () => actualPort,
  });

  httpServer.on('error', async (error) => {
    if (error.code === 'EADDRINUSE' && config.port !== 0) {
      try {
        const response = await fetch(`http://127.0.0.1:${config.port}/health`);
        const health = await response.json();
        if (health?.name === APP_NAME) {
          logger.info(`Arbiter is already running on port ${config.port}`);
          process.exit(0);
        }
      } catch {
        /* port is used by something else */
      }
      logger.error(`Port ${config.port} is already in use by another application`);
      process.exit(1);
    }
    logger.error('HTTP server failed', error);
    process.exit(1);
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  actualPort = httpServer.address().port;

  if (config.runner.enabled) {
    try {
      const { createRunnerServer } = await import('./runner/server.js');
      runnerServer = createRunnerServer({ config, logger, platform });
      logger.info(`Runner protocol: ws://127.0.0.1:${actualPort}/runner`);
    } catch (error) {
      logger.warn('runner protocol unavailable', error);
    }
  }

  wsServer = createWsServer({
    server: httpServer,
    config,
    engine,
    files,
    system,
    adapter: platform,
    audit,
    logger,
    getPort: () => actualPort,
    runner: runnerServer,
  });

  fs.writeFileSync(config.pidPath, String(process.pid), 'utf8');

  const url = `http://127.0.0.1:${actualPort}/`;
  const info = await platform.getSystemInfo();
  logger.info(`Arbiter ${APP_VERSION} ready`);
  logger.info(`Control panel: ${url}`);
  logger.info(`Platform: ${info.platform} ${info.release} (${info.arch}), ${
    info.powershell ? `PowerShell ${info.powershell}` : info.bash ? `bash ${info.bash}` : 'no shell runtime'
  }`);
  logger.info(`Data directory: ${config.dir}`);
  logger.info('Pairing token: available in the control panel (Settings) and in config.json');
  logger.info('MCP server: node src/mcp/mcp-server.js');

  if (args.open) {
    if (process.platform === 'win32') {
      try {
        const child = spawn('cmd.exe', ['/d', '/s', '/c', 'start', '', url], {
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
        });
        child.unref?.();
      } catch (error) {
        logger.warn('could not open the control panel', error);
      }
    } else {
      // xdg-open takes the URL as one argv entry; failures are reported, not thrown.
      platform.openPath(url)
        .then((result) => {
          if (!result.ok) logger.warn('could not open the control panel', result.message);
        })
        .catch((error) => logger.warn('could not open the control panel', error));
    }
  }
}

main().catch((error) => {
  process.stderr.write(`arbiter: ${error.stack || error.message}\n`);
  process.exit(1);
});
