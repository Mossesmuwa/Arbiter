#!/usr/bin/env node
/**
 * Start the Arbiter service detached in the background.
 *
 * Usage:
 *   node scripts/start-background.js [--port 17373] [--no-wait] [--timeout 15000]
 *
 * The service itself accepts `--background`; this helper exists so a plain
 * `node scripts/start-background.js` from a checkout behaves like the
 * installed hidden VBS launcher: no console, no blocking parent.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
// Works both from a checkout (scripts\) and from an installed copy at the
// application root.
const appRoot =
  [path.resolve(scriptDir, ".."), scriptDir].find((candidate) =>
    existsSync(path.join(candidate, "src", "index.js")),
  ) ?? path.resolve(scriptDir, "..");
const entry = path.join(appRoot, "src", "index.js");

function usage() {
  console.log(
    [
      "Usage: node scripts/start-background.js [options]",
      "",
      "Options:",
      "  --port <number>    Service port (default: 17373, env ARBITER_PORT)",
      "  --timeout <ms>     Health wait timeout (default: 15000)",
      "  --no-wait          Do not wait for /health",
      "  -h, --help         Show this help",
    ].join("\n"),
  );
}

function readValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`Missing value for ${name}`);
  }
  return value;
}

function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    usage();
    process.exit(0);
  }

  const portText = readValue(argv, "--port") ?? process.env.ARBITER_PORT ?? "17373";
  const port = Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${portText}`);
  }

  const timeoutText = readValue(argv, "--timeout") ?? "15000";
  const timeout = Number.parseInt(timeoutText, 10);
  if (!Number.isInteger(timeout) || timeout < 0) {
    throw new Error(`Invalid timeout: ${timeoutText}`);
  }

  return { port, timeout, wait: !argv.includes("--no-wait") };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function healthOk(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`arbiter: ${error.message}`);
    usage();
    process.exit(2);
  }

  if (!existsSync(entry)) {
    console.error(`arbiter: service entry point not found: ${entry}`);
    process.exit(1);
  }

  if (await healthOk(options.port)) {
    console.log(`Arbiter is already running: http://127.0.0.1:${options.port}/`);
    return;
  }

  const args = [entry, "--background", "--port", String(options.port)];
  const child = spawn(process.execPath, args, {
    cwd: appRoot,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  console.log(`Started Arbiter service (pid ${child.pid}) on port ${options.port}.`);

  if (!options.wait) return;

  const deadline = Date.now() + options.timeout;
  while (Date.now() < deadline) {
    if (await healthOk(options.port)) {
      console.log(`Control panel: http://127.0.0.1:${options.port}/`);
      return;
    }
    await sleep(400);
  }

  const dataDirHint = process.env.ARBITER_HOME || "%USERPROFILE%\\.arbiter";
  console.error(
    `arbiter: service did not answer /health within ${options.timeout}ms. ` +
      `Check ${dataDirHint} for logs, or run: node "${entry}" (keeping ARBITER_HOME/ARBITER_PORT if you set them)`,
  );
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(`arbiter: ${error.stack ?? error.message}`);
  process.exit(1);
});
