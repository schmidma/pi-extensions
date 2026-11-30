#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Registry } from '../lib/registry.mjs';
import { formatSessionLabel, resolveAgentDir, restoreAll, restoreSession, runAdmission } from '../lib/restore.mjs';

const usage = 'Usage: open-sessions list | open <absolute-file> | restore-all | forget <absolute-file>';

function report(result) {
  const output = result.status === 'acknowledged' || result.alreadyRunning ? console.log : console.error;
  const reason = result.reason ? `: ${result.reason.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')}` : '';
  output(`${result.status} ${JSON.stringify(result.path)}${reason}`);
  return result.status === 'acknowledged' || result.alreadyRunning;
}

export async function main(args, options = {}) {
  const [command, ...values] = args;
  try {
    if (command === '__admit' && values.length === 3) {
      // Pi shares the foreground process group and handles terminal interrupts
      // itself. Do not let Ctrl-C take down its wrapper before startup settles.
      const onInterrupt = () => {};
      process.on('SIGINT', onInterrupt);
      try {
        return await runAdmission(...values, options);
      } finally {
        process.off('SIGINT', onInterrupt);
      }
    }
    if (command === 'list' && values.length === 0) {
      const registry = new Registry(resolveAgentDir(options.agentDir));
      try {
        for (const entry of await registry.list()) {
          console.log(`${formatSessionLabel(entry)}\t${JSON.stringify(entry.path)}`);
        }
      } finally {
        await registry.close();
      }
      return 0;
    }
    if (command === 'forget' && values.length === 1 && isAbsolute(values[0])) {
      const registry = new Registry(resolveAgentDir(options.agentDir));
      try {
        registry.forget(values[0]);
        console.log(`Forgot ${JSON.stringify(values[0])}; no session file was deleted.`);
      } finally {
        registry.close();
      }
      return 0;
    }
    if (command === 'open' && values.length === 1 && isAbsolute(values[0])) {
      return report(await restoreSession(values[0], options)) ? 0 : 1;
    }
    if (command === 'restore-all' && values.length === 0) {
      const results = await restoreAll(options);
      return results.map(report).every(Boolean) ? 0 : 1;
    }
    console.error(usage);
    return 2;
  } catch (error) {
    console.error(`open-sessions: ${error.message ?? String(error)}`);
    return 1;
  }
}

const entry = process.argv[1];
if (import.meta.main ?? (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
