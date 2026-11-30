import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Registry } from '../lib/registry.mjs';
import { restoreAll, restoreSession, runAdmission } from '../lib/restore.mjs';

const cliUrl = new URL('../bin/open-sessions.mjs', import.meta.url);
const cliPath = fileURLToPath(cliUrl);
const extensionPath = fileURLToPath(new URL('../extensions/open-sessions/index.ts', import.meta.url));
const registryUrl = new URL('../lib/registry.mjs', import.meta.url);
const linux = { skip: process.platform !== 'linux' };

function fixture(t, piBody = '', piExists = true) {
  const root = mkdtempSync(join(tmpdir(), 'open-sessions-test-'));
  const agentDir = join(root, 'agent dir');
  const cwd = join(root, 'Pi project');
  const kittyCwd = join(root, 'Kitty startup');
  mkdirSync(cwd);
  mkdirSync(kittyCwd);
  const registry = new Registry(agentDir);
  t.after(() => {
    try { registry.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  function remember(id, filename = `${id}.jsonl`) {
    const path = join(cwd, filename);
    const timestamp = new Date().toISOString();
    const entries = [
      { type: 'session', version: 3, timestamp, id, cwd },
      { type: 'session_info', name: `Session ${id}`, id: '01234567', parentId: null, timestamp },
    ];
    writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    registry.leave(registry.bind(path, id));
    return path;
  }

  const piCommand = join(root, 'fake-pi.mjs');
  const kittyCommand = join(root, 'fake-kitty.mjs');
  if (piExists) {
    writeFileSync(piCommand, String.raw`#!${process.execPath}
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { Registry } from ${JSON.stringify(registryUrl.href)};
      const root = ${JSON.stringify(root)};
      const args = process.argv.slice(2);
      const path = args[3];
      const { id } = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]);
      const { PI_CODING_AGENT_DIR: agentDir, PI_OPEN_SESSIONS_TOKEN: token } = process.env;
      writeFileSync(join(root, id + '.pi'), JSON.stringify({ args, cwd: process.cwd(), agentDir, token }));
      const until = async (name) => {
        for (let i = 0; i < 250; i++) {
          if (existsSync(join(root, name))) return;
          await delay(20);
        }
        throw new Error('Fixture did not observe ' + name);
      };
      ${piBody}
    `.trimEnd(), { mode: 0o700 });
  }

  // Stand-in Kitty validates the actual dispatch argv, then exercises the CLI's
  // private command with a fake Pi injected by absolute executable path.
  const driver = `
    const { main } = await import(process.argv[2]);
    process.exitCode = await main(process.argv.slice(3), { piCommand: ${JSON.stringify(piCommand)} });
  `;
  writeFileSync(kittyCommand, String.raw`#!${process.execPath}
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const [node, cli, command, dir, path, token] = process.argv.slice(2);
    assert.equal(node, process.execPath);
    assert.equal(cli, ${JSON.stringify(cliPath)});
    assert.equal(command, '__admit');
    assert.equal(dir, ${JSON.stringify(agentDir)});
    const { id } = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]);
    const result = spawnSync(node, ['--input-type=module', '-e', ${JSON.stringify(driver)}, '--', process.argv[1], cli, command, dir, path, token], {
      cwd: ${JSON.stringify(kittyCwd)},
      env: { ...process.env, PI_CODING_AGENT_DIR: 'wrong directory', PI_OPEN_SESSIONS_TOKEN: 'wrong token' },
      encoding: 'utf8',
    });
    writeFileSync(join(${JSON.stringify(root)}, id + '.kitty'), JSON.stringify(result));
    process.exitCode = result.status ?? 1;
  `.trimEnd(), { mode: 0o700 });

  return { root, cwd, registry, remember, options: { agentDir, kittyCommand, waitMs: 1500 } };
}

async function readWhenReady(root, filename) {
  const path = join(root, filename);
  for (let i = 0; i < 250; i++) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    await delay(20);
  }
  assert.fail(`Fixture did not produce ${filename}`);
}

function invoke(args, options = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 6000, ...options });
  assert.ifError(result.error);
  return result;
}

test('list uses the Pi agent directory and open requires an absolute file', linux, (t) => {
  const { root, remember } = fixture(t);
  const path = remember('listed');
  const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: '~/agent dir' };
  const result = invoke(['list'], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Session listed \[not running\]/);
  assert.ok(result.stdout.includes(JSON.stringify(path)));
  assert.equal(invoke(['open', 'relative.jsonl'], { env }).status, 2);
});

test('open succeeds for an already-running session but not for a queued restore', linux, (t) => {
  const { registry, remember, options } = fixture(t);
  const running = remember('running');
  const queued = remember('queued');
  registry.bind(running, 'running');
  registry.claim(queued);

  function open(path) {
    const driver = `
      import { main } from ${JSON.stringify(cliUrl.href)};
      process.exitCode = await main(process.argv.slice(1), ${JSON.stringify(options)});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', driver, '--', 'open', path], {
      encoding: 'utf8', timeout: 6000,
    });
    assert.ifError(result.error);
    return result;
  }

  const alreadyRunning = open(running);
  assert.equal(alreadyRunning.status, 0, alreadyRunning.stderr);
  assert.ok(alreadyRunning.stdout.startsWith(`skipped ${JSON.stringify(running)}`));
  assert.equal(alreadyRunning.stderr, '');

  const alreadyQueued = open(queued);
  assert.equal(alreadyQueued.status, 1);
  assert.equal(alreadyQueued.stdout, '');
  assert.ok(alreadyQueued.stderr.startsWith(`skipped ${JSON.stringify(queued)}`));
});

test('open and restore-all succeed for a running allocated file but not once it stops', linux, (t) => {
  const { root, cwd, registry, options } = fixture(t);
  const path = join(cwd, 'allocated.jsonl');
  const viewer = registry.bind(path, 'allocated');
  const kitty = join(root, 'kitty');
  writeFileSync(kitty, '#!/bin/sh\n: > "$0.launched"\nexit 2\n', { mode: 0o700 });
  const env = { ...process.env, PI_CODING_AGENT_DIR: options.agentDir, PATH: `${root}${delimiter}${process.env.PATH}` };
  const commands = [['open', path], ['restore-all']];

  for (const args of commands) {
    const result = invoke(args, { env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `skipped ${JSON.stringify(path)}: Session is already running`);
    assert.equal(result.stderr, '');
  }

  registry.leave(viewer);
  for (const args of commands) {
    const result = invoke(args, { env });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), `skipped ${JSON.stringify(path)}: Session file is missing`);
  }
  assert.equal(existsSync(`${kitty}.launched`), false);
  assert.deepEqual(registry.list().map(row => [row.path, row.status]), [[path, 'not running']]);
});

test('launchers and env shebangs ignore project executables in empty and relative PATH entries', linux, (t) => {
  const { root, cwd, registry, remember, options } = fixture(t);
  const trustedBin = join(root, 'trusted-bin');
  mkdirSync(trustedBin);
  mkdirSync(join(cwd, 'bin'));
  for (const file of ['pi', 'bin/flock', 'bin/kitty', 'bin/node']) {
    writeFileSync(join(cwd, file), '#!/bin/sh\nexit 42\n', { mode: 0o700 });
  }
  symlinkSync(process.execPath, join(trustedBin, 'node'));
  writeFileSync(join(trustedBin, 'kitty'), '#!/bin/sh\nexec "$@"\n', { mode: 0o700 });
  writeFileSync(join(trustedBin, 'pi'), `#!/usr/bin/env node
    import { Registry } from ${JSON.stringify(registryUrl.href)};
    const registry = new Registry(process.env.PI_CODING_AGENT_DIR);
    try {
      registry.bind(process.argv[5], 'safe', { token: process.env.PI_OPEN_SESSIONS_TOKEN, cwd: process.cwd() });
    } finally { registry.close(); }
  `, { mode: 0o700 });
  const env = { ...process.env, PI_CODING_AGENT_DIR: options.agentDir, PATH: ['', 'bin', trustedBin, process.env.PATH].join(delimiter) };
  const path = remember('safe');

  const opened = invoke(['open', path], { cwd, env });
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(opened.stdout.trim(), `acknowledged ${JSON.stringify(path)}`);

  // Admission must also sanitize independently of the environment Kitty got from dispatch.
  const { token } = registry.claim(path);
  const admitted = invoke(['__admit', options.agentDir, path, token], { cwd, env });
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.equal(registry.outcome(path, token), 'acknowledged');
});

test('a batch launches concurrently and reports acknowledgements and failures separately', linux, async (t) => {
  const { root, cwd, registry, remember, options } = fixture(t, `
    if (id === 'b') process.exit(17);
    await until('b.pi'); // a cannot acknowledge until b has launched.
    const registry = new Registry(agentDir);
    try { registry.leave(registry.bind(path, id, { token, cwd: process.cwd() }), { forget: true }); }
    finally { registry.close(); }
  `);
  const first = remember('a', 'a $(); "[x]".jsonl');
  const second = remember('b');
  const results = await restoreAll(options);
  assert.deepEqual(results.map(({ path, status }) => [path, status]), [
    [first, 'acknowledged'], [second, 'failed'],
  ]);
  const pi = await readWhenReady(root, 'a.pi');
  assert.deepEqual(pi.args, ['-e', extensionPath, '--session', first]);
  assert.equal(pi.agentDir, options.agentDir);
  assert.equal(pi.cwd, cwd);
  assert.equal(registry.outcome(first, pi.token), 'acknowledged');
  const failedPi = await readWhenReady(root, 'b.pi');
  assert.equal(registry.outcome(second, failedPi.token), 'superseded');
  assert.equal((await readWhenReady(root, 'a.kitty')).status, 0);
  assert.equal((await readWhenReady(root, 'b.kitty')).status, 17);
});

test('a timeout leaves the admitted child eligible to acknowledge, without retrying', linux, async (t) => {
  const { root, registry, remember, options } = fixture(t, `
    await until('release');
    const registry = new Registry(agentDir);
    try { registry.bind(path, id, { token, cwd: process.cwd() }); }
    finally { registry.close(); }
  `);
  const path = remember('slow');
  const release = join(root, 'release');
  try {
    const [result, competing] = await Promise.all([restoreSession(path, options), restoreSession(path, options)]);
    assert.equal(competing.status, 'skipped');
    assert.equal(result.status, 'pending');
    assert.equal(result.outcome, 'admitted');
    const pi = await readWhenReady(root, 'slow.pi');
    assert.equal(registry.outcome(path, pi.token), 'admitted');
    const retry = await restoreSession(path, options);
    assert.equal(retry.status, 'skipped');
    assert.match(retry.reason, /already admitted/);
  } finally {
    writeFileSync(release, '');
  }
  assert.equal((await readWhenReady(root, 'slow.kitty')).status, 0);
  assert.equal(registry.outcome(path, (await readWhenReady(root, 'slow.pi')).token), 'acknowledged');
});

test('spawn failure clears only the failed attempt and stale admission is rejected', linux, async (t) => {
  const { root, registry, remember, options } = fixture(t, '', false);
  const path = remember('missing');
  const missingKitty = await restoreSession(path, { ...options, kittyCommand: join(root, 'no-kitty') });
  assert.equal(missingKitty.status, 'failed');
  assert.match(missingKitty.reason, /Could not start Kitty/);

  assert.equal((await restoreSession(path, options)).status, 'failed');
  assert.match((await readWhenReady(root, 'missing.kitty')).stderr, /Could not start Pi/);
  const stale = registry.claim(path).token;
  registry.cancel(path, stale);
  const current = registry.claim(path).token;
  await assert.rejects(
    runAdmission(options.agentDir, path, stale, { piCommand: join(root, 'no-pi') }),
    /not queued for this token/,
  );
  assert.equal(registry.outcome(path, current), 'queued');
  assert.equal(registry.outcome(path, stale), 'superseded');
});
