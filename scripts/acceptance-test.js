#!/usr/bin/env node
/**
 * Manual acceptance runner.
 *
 * Starts a throwaway service (temp data dir + free port), then exercises the
 * exact WebSocket protocol the Firefox extension uses: real PowerShell output,
 * approval, denial, cancel, emergency stop, files, Node/Python, session grants,
 * and MCP. Prints PASS/FAIL for every step.
 */
import { runAcceptance } from '../tests/acceptance-flow.js';

try {
  await runAcceptance({ log: (line) => console.log(line) });
  process.exit(0);
} catch (error) {
  console.error('\nACCEPTANCE FAILED\n');
  console.error(error.stack || error.message);
  process.exit(1);
}
