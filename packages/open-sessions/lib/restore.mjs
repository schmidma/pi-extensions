import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { helperCommands } from './helpers.mjs';
import { AlreadyRunning, Registry, RegistrySkip } from './registry.mjs';

const cliPath = fileURLToPath(new URL('../bin/open-sessions.mjs', import.meta.url));
const extensionPath = fileURLToPath(new URL('../extensions/open-sessions/index.ts', import.meta.url));
const startupWaitMs = 5000;

export function resolveAgentDir(value = process.env.PI_CODING_AGENT_DIR) {
  if (!value) return resolve(homedir(), '.pi', 'agent');
  if (value === '~') return resolve(homedir());
  if (value.startsWith('~/')) return resolve(homedir(), `.${value.slice(1)}`);
  if (value.startsWith('file://')) return fileURLToPath(value);
  return resolve(value);
}

export function formatSessionLabel({ path, sessionId, cwd, name, status, unavailable }) {
  const label = `${name || sessionId || basename(path)} [${status}]`;
  return `${label}${cwd ? ` (${cwd})` : ''}${unavailable ? `: ${unavailable}` : ''}`
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function requireAbsolute(path, label) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
    throw new Error(`${label} must be an absolute path`);
  }
}

function watchChild(command, argv, options) {
  const child = spawn(command, argv, { shell: false, ...options });
  let result;
  const done = new Promise((finished) => {
    child.once('error', (error) => finished(result = { error }));
    child.once('exit', (code, signal) => finished(result = { code, signal }));
  });
  if (options.detached) child.unref();
  return { done, get result() { return result; } };
}

function childFailure(command, { error, code, signal }) {
  return error ? `Could not start ${command}: ${message(error)}`
    : `${command} exited before Pi acknowledged startup (${signal ?? `code ${code}`})`;
}

function pollDelay(deadline) {
  return delay(Math.max(0, Math.min(50, deadline - performance.now())));
}

function cancelQueuedFailure(registry, path, token, reason) {
  try {
    if (!registry.cancel(path, token, { queuedOnly: true })) return undefined;
  } catch (error) {
    reason += `; could not cancel attempt: ${message(error)}`;
  }
  return { path, status: 'failed', reason };
}

async function dispatch(registry, agentDir, path, { kittyCommand = 'kitty', waitMs = startupWaitMs, expectedId }) {
  if (process.platform !== 'linux') {
    return { path, status: 'failed', reason: 'Opening sessions requires Kitty on Linux' };
  }
  if (!Number.isFinite(waitMs) || waitMs <= 0) throw new Error('waitMs must be a positive, finite duration');

  let token;
  try {
    ({ token, path } = registry.claim(path, expectedId));
  } catch (error) {
    return { path, status: error instanceof RegistrySkip ? 'skipped' : 'failed',
      alreadyRunning: error instanceof AlreadyRunning, reason: message(error) };
  }

  let kitty;
  try {
    const { env, executable } = helperCommands();
    // A bundled Pi executable is not a general-purpose JS interpreter.
    const node = executable(process.versions.bun ? 'node' : process.execPath);
    kitty = watchChild(executable(kittyCommand), [node, cliPath, '__admit', agentDir, path, token], {
      detached: true,
      stdio: 'ignore',
      env,
    });
  } catch (error) {
    const reason = childFailure('Kitty', { error });
    return cancelQueuedFailure(registry, path, token, reason) ?? { path, status: 'failed', reason };
  }

  const deadline = performance.now() + waitMs;
  try {
    for (;;) {
      const outcome = registry.outcome(path, token);
      if (outcome === 'acknowledged') return { path, status: 'acknowledged' };
      if (outcome === 'superseded') {
        return { path, status: 'failed', reason: kitty.result
          ? childFailure('Kitty', kitty.result)
          : 'Attempt is no longer current; startup could not be confirmed' };
      }
      // Once admitted, only the wrapper can tell whether its Pi child failed;
      // Kitty exiting alone must not revoke an admitted attempt.
      if (kitty.result && kitty.result.code !== 0 && outcome === 'queued') {
        const failure = cancelQueuedFailure(registry, path, token, childFailure('Kitty', kitty.result));
        if (failure) return failure;
        continue; // Admission won the transaction; observe its outcome instead.
      }
      if (performance.now() >= deadline) {
        return { path, status: 'pending', outcome, reason: `Pi has not acknowledged startup (${outcome})` };
      }
      await pollDelay(deadline);
    }
  } catch (error) {
    // Failed observation is not proof of failed startup.
    return { path, status: 'failed', reason: `Could not confirm startup: ${message(error)}` };
  }
}

// Each result has a path and status: acknowledged, pending, skipped, or failed.
export async function restoreSession(path, options = {}) {
  requireAbsolute(path, 'Session file');
  const agentDir = resolveAgentDir(options.agentDir);
  const registry = new Registry(agentDir);
  try {
    return await dispatch(registry, agentDir, path, options);
  } finally {
    await registry.close();
  }
}

export async function restoreAll(options = {}) {
  const agentDir = resolveAgentDir(options.agentDir);
  const registry = new Registry(agentDir);
  try {
    const entries = await registry.list();
    return await Promise.all(entries.map(async (entry) => {
      try {
        if (entry.status === 'running') {
          return { path: entry.path, status: 'skipped', reason: 'Session is already running', alreadyRunning: true };
        }
        if (entry.unavailable || entry.status !== 'not running') {
          return { path: entry.path, status: 'skipped', reason: entry.unavailable || entry.status, alreadyRunning: false };
        }
        requireAbsolute(entry.path, 'Session file');
        return await dispatch(registry, agentDir, entry.path, { ...options, expectedId: entry.sessionId });
      } catch (error) {
        return { path: entry.path, status: 'failed', reason: message(error) };
      }
    }));
  } finally {
    await registry.close();
  }
}

// Private Kitty entry point. The token and registry are fixed by the caller,
// irrespective of Kitty's cwd or the values it inherits in its environment.
export async function runAdmission(agentDir, path, token, { piCommand = 'pi' } = {}) {
  requireAbsolute(agentDir, 'Agent directory');
  requireAbsolute(path, 'Session file');
  if (typeof token !== 'string' || !token || token.includes('\0')) throw new Error('Missing or invalid attempt token');

  const registry = new Registry(agentDir);
  let admission;
  try {
    admission = registry.admit(path, token);
    // This is Kitty's foreground command. Stay with Pi, inheriting the TTY.
    // After ack the token is spent: retaining this attempt-specific fd does
    // not reserve the session or prevent a future launch. No monitor needed.
    try {
      const { env, executable } = helperCommands({ PI_CODING_AGENT_DIR: agentDir, PI_OPEN_SESSIONS_TOKEN: token });
      const pi = watchChild(executable(piCommand), ['-e', extensionPath, '--session', admission.path], {
        cwd: admission.cwd,
        stdio: 'inherit',
        env,
      });
      const { error, code } = await pi.done;
      if (error) throw error;
      return code ?? 1; // The dispatcher's startup result comes from the ack, not this code.
    } catch (error) {
      throw new Error(childFailure('Pi', { error }));
    }
  } finally {
    try {
      // Never cancel a matching *admitted* attempt if this gate was denied:
      // another invocation with the same token may already own it.
      registry.cancel(path, token, { queuedOnly: !admission });
    } finally {
      registry.close(); // releases our attempt fd, if any
    }
  }
}
