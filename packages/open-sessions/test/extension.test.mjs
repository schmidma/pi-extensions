import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findPiHost, resolveHostPackage } from '../../../tests/pi-host.mjs';
import { Registry } from '../lib/registry.mjs';

// Exercise Pi's actual CustomEditor input routing without reading user settings.
const host = findPiHost('PI_OPEN_SESSIONS_HOST');
const hostEntry = resolveHostPackage(host, '@earendil-works/pi-coding-agent').entry;
const { createJiti } = createRequire(join(host, 'package.json'))('jiti');
const loadExtension = () => createJiti(import.meta.url, {
  fsCache: false,
  moduleCache: false,
  alias: { '@earendil-works/pi-coding-agent': hostEntry },
}).import('../extensions/open-sessions/index.ts', { default: true });
const openSessions = await loadExtension();
const { CustomEditor } = await import(hostEntry);
const { Editor } = await import(resolveHostPackage(host, '@earendil-works/pi-tui').entry);
const { KeybindingsManager } = await import(join(host, 'dist/core/keybindings.js'));

const tokenKey = 'PI_OPEN_SESSIONS_TOKEN';
const extensionPath = fileURLToPath(new URL('../extensions/open-sessions/index.ts', import.meta.url));
const ownCloseCommand = { name: 'session-close', source: 'extension', sourceInfo: { path: extensionPath } };

const ctrlD = '\x04';
const plain = (value) => value;
const theme = { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } };

function editorHost(bindings) {
  const tui = { requestRender: () => ui.onRender?.() };
  const keys = new KeybindingsManager(bindings);
  const defaultEditor = new CustomEditor(tui, theme, keys);
  let editor = defaultEditor, factory;
  editor.focused = true;
  const ui = {
    get editor() { return editor; },
    getEditorComponent: () => factory,
    setEditorComponent(next) {
      const text = editor.getText();
      editor.focused = false;
      factory = next; // Pi publishes the outermost factory before invoking it.
      editor = next ? next(tui, theme, keys) : defaultEditor;
      editor.setText(text);
      editor.focused = true;
    },
  };
  return ui;
}

function harness({
  path, sessionId, cwd = path && dirname(path), mode = 'tui', choose = () => undefined,
  commandList = [ownCloseCommand], waitForIdle = async () => {}, ui = editorHost(),
} = {}, factory = openSessions) {
  const events = new Map();
  const commands = new Map();
  const notifications = [];
  const selects = [];
  const deliveries = [];
  let shutdowns = 0, aborts = 0, idle = true, dispatched, contextValid = true;
  factory({
    on: (event, handler) => events.set(event, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerShortcut: (key) => assert.fail(`unexpected global shortcut: ${key}`),
    getCommands: () => commandList,
    sendUserMessage(text, options) {
      deliveries.push({ text, options });
      if (options?.expandPromptTemplates && !options.deliverAs) {
        dispatched = commands.get(text.slice(1))?.handler('', commandCtx);
      }
    },
  });
  const ctx = {
    mode,
    hasUI: mode === 'tui' || mode === 'rpc',
    sessionManager: { getSessionFile: () => path, getSessionId: () => sessionId, getCwd: () => cwd },
    shutdown: () => { shutdowns++; },
    isIdle: () => idle,
    abort: () => { aborts++; },
    waitForIdle,
    get ui() {
      assert.ok(contextValid, 'accessed UI on an invalidated context');
      return extensionUI;
    },
  };
  const extensionUI = {
    getEditorComponent: ui.getEditorComponent,
    setEditorComponent: ui.setEditorComponent,
    select: async (title, options) => {
      selects.push({ title, options });
      return choose(options);
    },
    notify: (message, level) => notifications.push({ message, level }),
  };
  const commandCtx = {
    ...ctx,
    get mode() {
      assert.ok(contextValid, 'accessed mode on an invalidated command context');
      return ctx.mode;
    },
    get sessionManager() {
      assert.ok(contextValid, 'accessed sessionManager on an invalidated command context');
      return ctx.sessionManager;
    },
  };
  const emit = (type, data) => events.get(type)?.({ type, ...data }, ctx);
  return {
    notifications,
    selects,
    deliveries,
    get shutdowns() { return shutdowns; },
    get aborts() { return aborts; },
    set idle(value) { idle = value; },
    set sessionId(value) { sessionId = value; },
    emit,
    start: (reason = 'startup') => emit('session_start', { reason }),
    stop: (event = { reason: 'quit' }) => emit('session_shutdown', event),
    command: (name = 'open-sessions') => commands.get(name).handler('', commandCtx),
    invalidateContext: () => { contextValid = false; },
    ui,
    async press(key = ctrlD) {
      dispatched = undefined;
      ui.editor.handleInput(key);
      await dispatched;
    },
  };
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'open-sessions-extension-'));
  const agentDir = join(dir, 'agent');
  const originalEnv = { ...process.env };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env[tokenKey];
  const runtimeStack = [];
  const registry = new Registry(agentDir);
  t.after(async () => {
    try {
      for (const runtime of runtimeStack.reverse()) await runtime.stop();
      await registry.close();
    } finally {
      for (const key of ['PI_CODING_AGENT_DIR', 'PATH', tokenKey]) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
  return {
    dir,
    registry,
    runtime(options, factory) {
      const runtime = harness(options, factory);
      runtimeStack.push(runtime);
      return runtime;
    },
    async session(sessionId, { persisted = true } = {}) {
      const path = join(dir, `${sessionId}.jsonl`);
      if (persisted) {
        const header = { type: 'session', version: 3, id: sessionId, cwd: dir, timestamp: new Date().toISOString() };
        await writeFile(path, `${JSON.stringify(header)}\n`);
      }
      return { path, sessionId };
    },
    async rows() {
      return new Map((await registry.list()).map((row) => [row.path, row.status]));
    },
    async retain({ path, sessionId }) {
      const binding = await registry.bind(path, sessionId, {});
      await registry.leave(binding, { forget: false });
    },
  };
}

const linuxOnly = { skip: process.platform !== 'linux' };

test('enrolls an allocated file before persistence; /session-close forgets it at quit', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('allocated', { persisted: false });
  const tui = f.runtime(s);
  await tui.start();
  assert.deepEqual([...await f.rows()], [[s.path, 'running']]);
  await assert.rejects(readFile(s.path), { code: 'ENOENT' });
  await tui.command('session-close');
  assert.equal(tui.shutdowns, 1);
  assert.equal(tui.aborts, 0);
  assert.deepEqual([...await f.rows()], [[s.path, 'running']]);
  await tui.stop();
  assert.deepEqual([...await f.rows()], []);
});

test('Ctrl+D forward-deletes a draft and only closes a focused, empty prompt without autocomplete', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('shared');
  const tui = f.runtime(s);
  await tui.start();
  const other = f.registry.bind(s.path, s.sessionId);
  const { editor } = tui.ui;
  assert.equal(editor.embedWorkingStatus, true);
  editor.setText('draft');
  editor.handleInput('\x01'); // Start of line, so forward delete removes `d`.
  await tui.press();
  assert.equal(editor.getText(), 'raft');
  editor.setText(' ');
  await tui.press();
  editor.setText('');
  editor.focused = false;
  await tui.press();
  editor.focused = true;
  const popup = Promise.withResolvers();
  editor.setAutocompleteProvider({
    getSuggestions: () => ({ items: [{ value: 'hello', label: 'hello' }, { value: 'help', label: 'help' }], prefix: '' }),
    shouldTriggerFileCompletion: () => true,
  });
  tui.ui.onRender = () => { if (editor.isShowingAutocomplete()) popup.resolve(); };
  editor.handleInput('\t');
  await popup.promise;
  await tui.press();
  assert.equal(editor.isShowingAutocomplete(), true);
  assert.deepEqual(tui.deliveries, []);
  assert.equal(tui.shutdowns, 0);
  editor.handleInput('\x1b');
  await tui.press();
  assert.deepEqual(tui.deliveries, [{ text: '/session-close', options: { expandPromptTemplates: true } }]);
  assert.equal(tui.shutdowns, 1);
  await tui.stop();
  assert.deepEqual([...await f.rows()], [[s.path, 'running']]);
  f.registry.leave(other);
  assert.deepEqual([...await f.rows()], [[s.path, 'not running']]);
  assert.equal(JSON.parse(await readFile(s.path, 'utf8')).id, s.sessionId);
});

test('the factory preserves a predecessor, composes under a later wrapper, and follows app.exit remaps', linuxOnly, async (t) => {
  const f = await fixture(t);
  const ui = editorHost({ 'app.exit': 'alt+x' });
  const calls = [];
  let original;
  class ExistingEditor extends CustomEditor {
    handleInput(data) {
      calls.push(data);
      super.handleInput(data);
    }
  }
  ui.setEditorComponent((...args) => (original = new ExistingEditor(...args)));
  const tui = f.runtime({ ...await f.session('composed'), ui });
  await tui.start();
  assert.equal(ui.editor, original);
  const staleExit = ui.editor.onCtrlD;
  const inner = ui.getEditorComponent();
  const outer = (...args) => inner(...args);
  ui.setEditorComponent(outer);
  assert.equal(ui.editor, original);
  await tui.start();
  assert.equal(ui.getEditorComponent(), outer);
  staleExit(); // A replaced editor cannot dispatch, even if its callback is retained.
  await tui.press();
  assert.deepEqual(tui.deliveries, []);
  await tui.press('\x1bx');
  assert.deepEqual(calls, [ctrlD, '\x1bx']);
  assert.deepEqual(tui.notifications, []);
  assert.equal(tui.shutdowns, 1);
});

test('existing exit behavior and incompatible editors are preserved, with one diagnostic', linuxOnly, async (t) => {
  const f = await fixture(t);
  for (const kind of ['explicit', 'incompatible']) {
    const ui = editorHost();
    let original, exits = 0;
    const onCtrlD = () => { exits++; };
    ui.setEditorComponent((...args) => {
      if (kind === 'incompatible') return (original = new Editor(...args.slice(0, 2)));
      original = new CustomEditor(...args);
      original.onCtrlD = onCtrlD;
      return original;
    });
    const tui = f.runtime({ ...await f.session(kind), ui });
    await tui.start();
    ui.setEditorComponent(ui.getEditorComponent());
    assert.equal(ui.editor, original);
    assert.equal(original.onCtrlD, kind === 'explicit' ? onCtrlD : undefined);
    await tui.press();
    assert.equal(exits, kind === 'explicit' ? 1 : 0);
    assert.deepEqual(tui.deliveries, []);
    assert.equal(tui.notifications.length, 1);
    assert.match(tui.notifications[0].message, /Use \/session-close/);
    await tui.command('session-close');
    assert.equal(tui.shutdowns, 1);
    await tui.stop();
  }
});

test('a duplicate start cannot take ownership from the installed editor', linuxOnly, async (t) => {
  const f = await fixture(t);
  const session = await f.session('duplicate');
  const ui = editorHost();
  const original = f.runtime({ ...session, ui });
  await original.start();
  const originalFactory = ui.getEditorComponent();
  const duplicate = f.runtime({ ...session, ui });
  await duplicate.start();
  assert.equal(ui.getEditorComponent(), originalFactory);
  await duplicate.stop();
  assert.deepEqual([...await f.rows()], [[session.path, 'running']]);
  await original.press();
  assert.equal(original.shutdowns, 1);
  assert.equal(duplicate.shutdowns, 0);
  await original.stop();
  assert.deepEqual([...await f.rows()], []);
});

test('an unresolved or foreign /session-close is never sent by Ctrl+D', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('unresolved');
  const foreignPath = join(f.dir, 'foreign.ts');
  await writeFile(foreignPath, 'export default () => {};\n');
  const foreignCommand = { ...ownCloseCommand, sourceInfo: { path: foreignPath } };
  for (const commandList of [
    [],
    [{ ...ownCloseCommand, source: 'prompt' }],
    [foreignCommand],
    [{ ...ownCloseCommand, name: 'session-close:1' }, { ...foreignCommand, name: 'session-close:2' }],
  ]) {
    const tui = f.runtime({ ...s, commandList });
    await tui.start();
    await tui.press();
    assert.deepEqual(tui.deliveries, []);
    assert.equal(tui.shutdowns, 0);
    assert.equal(tui.notifications[0]?.level, 'warning');
    await tui.stop();
    assert.deepEqual([...await f.rows()], [[s.path, 'not running']]);
  }
});

test('unresolved /session-close input never reaches the model, including when typed after a collision', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('collision');
  const tui = f.runtime(s);
  await tui.start();
  assert.deepEqual(await tui.emit('input', { source: 'extension', text: '/session-close' }), { action: 'handled' });
  assert.deepEqual(tui.notifications, []);
  // Pi sends an input event when the bare command has been renamed by a collision.
  assert.deepEqual(await tui.emit('input', { source: 'interactive', text: '/session-close' }), { action: 'handled' });
  assert.equal(tui.notifications[0]?.level, 'warning');
  assert.match(tui.notifications[0]?.message, /could not resolve \/session-close/);
  assert.equal(tui.shutdowns, 0);
  assert.deepEqual([...await f.rows()], [[s.path, 'running']]);
  assert.equal(await tui.emit('input', { source: 'interactive', text: 'What does /session-close do?' }), undefined);
  assert.equal(await tui.emit('input', { source: 'extension', text: 'normal prompt' }), undefined);
});

test('a busy close aborts once and waits before requesting quit', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('busy');
  const idle = Promise.withResolvers();
  const tui = f.runtime({ ...s, waitForIdle: () => idle.promise });
  await tui.start();
  tui.idle = false;
  const close = tui.press();
  await tui.command('session-close'); // Repeat while the first close is still waiting.
  assert.equal(tui.aborts, 1);
  assert.equal(tui.shutdowns, 0);
  assert.deepEqual([...await f.rows()], [[s.path, 'running']]);
  tui.idle = true;
  idle.resolve();
  await close;
  assert.equal(tui.shutdowns, 1);
  await tui.stop();
  assert.deepEqual([...await f.rows()], []);
});

test('a pending close cannot follow a session replacement or a changed session identity', linuxOnly, async (t) => {
  const f = await fixture(t);
  const previous = await f.session('previous');
  const next = await f.session('next');
  const idle = Promise.withResolvers();
  const old = f.runtime({ ...previous, waitForIdle: () => idle.promise });
  await old.start();
  old.idle = false;
  const oldClose = old.command('session-close');
  await old.stop({ reason: 'resume', targetSessionFile: next.path });
  old.invalidateContext();
  const secondIdle = Promise.withResolvers();
  const replacement = f.runtime({ ...next, waitForIdle: () => secondIdle.promise });
  await replacement.start('resume');
  old.idle = true;
  idle.resolve();
  await oldClose;
  assert.equal(old.shutdowns, 0);
  assert.deepEqual([...await f.rows()], [[next.path, 'running']]);

  replacement.idle = false;
  const nextClose = replacement.command('session-close');
  replacement.sessionId = 'unexpected';
  replacement.idle = true;
  secondIdle.resolve();
  await nextClose;
  assert.equal(replacement.shutdowns, 0);
  await replacement.stop();
  assert.deepEqual([...await f.rows()], [[next.path, 'not running']]);
});

test('a failed close transaction retains membership but releases presence', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('failed-close');
  const tui = f.runtime(s);
  await tui.start();
  const db = new DatabaseSync(join(f.dir, 'agent', 'data', 'open-sessions', 'registry.sqlite'));
  try {
    db.exec(`CREATE TRIGGER fail_close BEFORE DELETE ON members
      BEGIN SELECT RAISE(ABORT, 'injected close persistence failure'); END`);
  } finally {
    db.close();
  }
  await tui.command('session-close');
  assert.equal(tui.shutdowns, 1);
  assert.throws(() => tui.stop(), /injected close persistence failure/);
  assert.deepEqual([...await f.rows()], [[s.path, 'not running']]);
});

test('ordinary quits retain membership regardless of host trigger metadata', linuxOnly, async (t) => {
  const f = await fixture(t);
  for (const trigger of [undefined, 'user', 'signal', 'unknown']) {
    const s = await f.session(`quit-${trigger}`);
    const tui = f.runtime(s);
    await tui.start();
    assert.equal((await f.rows()).get(s.path), 'running');
    await tui.stop(trigger === undefined ? { reason: 'quit' } : { reason: 'quit', trigger });
    assert.equal((await f.rows()).get(s.path), 'not running');
  }
});

test('reload retains its lock; new, resume and fork transfer on start, including to pathless', linuxOnly, async (t) => {
  const f = await fixture(t);
  let current = await f.session('first');
  let tui = f.runtime(current);
  await tui.start();

  // A cancelled native switch only reaches the preflight event.
  await tui.emit('session_before_switch', { reason: 'resume' });
  await tui.emit('session_before_fork', { entryId: 'cancelled' });
  assert.deepEqual([...await f.rows()], [[current.path, 'running']]);

  const old = tui, { ui } = old;
  const staleExit = ui.editor.onCtrlD;
  ui.setEditorComponent(undefined); // Pi clears its factory during runtime replacement.
  await old.stop({ reason: 'reload' });
  old.invalidateContext();
  assert.deepEqual([...await f.rows()], [[current.path, 'running']]);
  assert.equal(ui.getEditorComponent(), undefined);
  const reloadedFactory = await loadExtension();
  tui = f.runtime({ ...current, ui }, reloadedFactory);
  await tui.start('reload');
  staleExit();
  assert.deepEqual(old.deliveries, []);
  assert.equal(typeof ui.editor.onCtrlD, 'function');
  assert.deepEqual([...await f.rows()], [[current.path, 'running']]);

  for (const reason of ['new', 'resume', 'fork']) {
    const next = await f.session(reason);
    await tui.stop({ reason, targetSessionFile: next.path });
    assert.deepEqual([...await f.rows()], [[current.path, 'running']]);
    tui = f.runtime(next);
    await tui.emit('session_start', { reason, previousSessionFile: current.path });
    assert.deepEqual([...await f.rows()], [[next.path, 'running']]);
    current = next;
  }
  await tui.stop({ reason: 'new' });
  const pathless = f.runtime();
  await pathless.start('new');
  assert.deepEqual([...await f.rows()], []);
});

test('switch to a replaced file retires old presence without retargeting the stale entry', linuxOnly, async (t) => {
  const f = await fixture(t);
  const original = await f.session('original');
  const stale = await f.session('stale');
  await f.retain(stale);
  await writeFile(stale.path, JSON.stringify({ type: 'session', id: 'different', cwd: f.dir }));
  const tui = f.runtime(original);
  await tui.start();
  await tui.stop({ reason: 'resume' });
  const replacement = f.runtime({ ...stale, sessionId: 'different' });
  await replacement.start('resume');
  assert.equal(replacement.ui.getEditorComponent(), undefined);
  const [row] = f.registry.list();
  assert.deepEqual([...await f.rows()], [[stale.path, 'not running']]);
  assert.equal(row.sessionId, 'stale');
  assert.match(row.unavailable, /different session ID/);
});

test('non-interactive modes never enroll, close, or open the picker', linuxOnly, async (t) => {
  const f = await fixture(t);
  const s = await f.session('non-interactive');
  for (const mode of ['rpc', 'json', 'print']) {
    const run = f.runtime({ ...s, mode });
    await run.start();
    await run.command();
    await run.command('session-close');
    await run.stop();
    assert.equal(run.ui.getEditorComponent(), undefined);
    assert.equal(run.shutdowns, 0);
    assert.deepEqual(run.deliveries, []);
    assert.deepEqual(run.selects, []);
    assert.deepEqual(run.notifications, []);
  }
  assert.deepEqual([...await f.rows()], []);
});

test('restored startup consumes the token even when Pi loads the factory twice', linuxOnly, async (t) => {
  const f = await fixture(t);
  const original = await f.session('original');
  await f.retain(original);
  const { token } = await f.registry.claim(original.path);
  const admission = await f.registry.admit(original.path, token);
  try {
    process.env[tokenKey] = token;
    f.runtime(original); // Trust bootstrap factory does not get session_start.
    assert.equal(process.env[tokenKey], undefined);
    const tui = f.runtime(original);
    await tui.start();
    assert.equal(tui.shutdowns, 0);
    assert.equal(await f.registry.outcome(original.path, token), 'acknowledged');
    assert.equal((await f.rows()).get(original.path), 'running');
  } finally {
    await admission.close();
  }
});

test('rejected restore never falls back to enrollment or forgets the original', linuxOnly, async (t) => {
  const f = await fixture(t);
  const original = await f.session('original');
  const different = await f.session('different');
  await f.retain(original);
  const { token } = await f.registry.claim(original.path);
  const admission = await f.registry.admit(original.path, token);
  try {
    for (const [attemptToken, target] of [
      ['rejected-token', original],
      [token, different],
      [token, { ...original, sessionId: 'unexpected-id' }],
      [token, { ...original, cwd: tmpdir() }],
      [token, {}],
    ]) {
      process.env[tokenKey] = attemptToken;
      const tui = f.runtime(target);
      assert.equal(process.env[tokenKey], undefined);
      await tui.start();
      assert.equal(tui.shutdowns, 1);
      assert.equal(tui.notifications[0]?.level, 'error');
      // Even an intervening start (without the token) cannot enroll the wrong file.
      await tui.start('reload');
      await tui.stop();
      assert.deepEqual([...(await f.rows()).keys()], [original.path]);
      assert.notEqual(await f.registry.outcome(original.path, token), 'acknowledged');
    }

    assert.equal(await f.registry.cancel(original.path, token), true);
    process.env[tokenKey] = token;
    const cancelled = f.runtime(original);
    await cancelled.start();
    assert.equal(cancelled.shutdowns, 1);
    await cancelled.stop();
    assert.deepEqual([...await f.rows()], [[original.path, 'not running']]);
  } finally {
    await admission.close();
  }
});

test('a pathless TUI keeps its editor and can use the native picker; empty and cancel do not launch', linuxOnly, async (t) => {
  const f = await fixture(t);
  const tui = f.runtime();
  const predecessor = (...args) => new CustomEditor(...args);
  tui.ui.setEditorComponent(predecessor);
  const editor = tui.ui.editor;
  await tui.start();
  assert.equal(tui.ui.getEditorComponent(), predecessor);
  assert.equal(tui.ui.editor, editor);
  await tui.command('session-close');
  assert.equal(tui.shutdowns, 0);
  assert.match(tui.notifications.pop().message, /no tracked session/);
  await tui.command();
  assert.equal(tui.selects.length, 0);
  assert.match(tui.notifications.pop().message, /no open sessions/i);

  const stopped = await f.session('stopped');
  await f.retain(stopped);
  await tui.command();
  assert.match(tui.selects[0].options.join('\n'), /stopped.*not running/);
  assert.equal(tui.notifications.length, 0);
  assert.equal((await f.rows()).get(stopped.path), 'not running');
});

test('the picker restores the selected path and reports mixed restore-all results', linuxOnly, async (t) => {
  const f = await fixture(t);
  const bin = join(f.dir, 'bin');
  const launches = join(f.dir, 'launches');
  await mkdir(bin);
  await writeFile(join(bin, 'kitty'), `#!/bin/sh\nprintf '%s\\n' "$5" >> '${launches}'\nexit 2\n`, { mode: 0o700 });
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;

  const running = await f.session('running-session');
  const stopped = await f.session('stopped-session');
  await f.retain(stopped);
  let restoreAll = false;
  const tui = f.runtime({
    ...running,
    choose: (options) => options.includes('Open in Kitty') ? 'Open in Kitty'
      : options.find((option) => restoreAll ? /restore all/i.test(option) : /\bstopped-session\b/.test(option)),
  });
  await tui.start();
  await tui.command();
  assert.deepEqual((await readFile(launches, 'utf8')).trim().split('\n'), [stopped.path]);
  assert.ok(tui.notifications.some(({ message, level }) => message.includes(stopped.path) && level === 'warning'));

  restoreAll = true;
  tui.notifications.length = 0;
  await tui.command();
  assert.deepEqual((await readFile(launches, 'utf8')).trim().split('\n'), [stopped.path, stopped.path]);
  assert.ok(tui.notifications.some(({ message, level }) => message.includes(stopped.path) && level === 'warning'));
  assert.ok(tui.notifications.some(({ message }) => message.includes(running.path) && /skipped/i.test(message)));
});
