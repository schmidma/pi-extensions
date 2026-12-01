import { CustomEditor, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry } from '../../lib/registry.mjs';
import { formatSessionLabel, resolveAgentDir, restoreAll, restoreSession } from '../../lib/restore.mjs';

const stateKey = Symbol.for('pi-extensions.open-sessions.lifecycle');
const tokenKey = 'PI_OPEN_SESSIONS_TOKEN';
const restoreAllChoice = 'Restore all stopped sessions';
const closeCommand = 'session-close';
const closePrompt = `/${closeCommand}`;
const extensionPath = fileURLToPath(import.meta.url);

function isOwnExtensionPath(path: string | undefined): boolean {
  if (!path || !isAbsolute(path)) return false;
  try {
    return realpathSync(path) === realpathSync(extensionPath);
  } catch {
    return false;
  }
}

type Binding = NonNullable<ReturnType<Registry['bind']>>;
type EditorFactory = NonNullable<ReturnType<ExtensionContext['ui']['getEditorComponent']>>;
type EditorAttachment = {
  ctx: ExtensionContext;
  observed?: EditorFactory;
  editor?: ReturnType<EditorFactory>;
};
type State = {
  pendingToken?: string;
  restoreRejected?: boolean;
  owner?: symbol;
  agentDir?: string;
  registry?: Registry;
  active?: { path: string; sessionId: string; binding: Binding };
};
const shared = globalThis as typeof globalThis & { [stateKey]?: State };

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

export default function openSessions(pi: ExtensionAPI) {
  // Factories can be evaluated during trust bootstrap and again before startup.
  // Scrub the environment immediately, but carry the token to the started TUI.
  const token = process.env[tokenKey];
  delete process.env[tokenKey];
  const state = shared[stateKey] ??= {};
  if (token !== undefined) state.pendingToken = token;

  const owner = Symbol();
  let tracked: State['active'];
  let closeIntent: State['active'];
  let closing = false;
  let attachment: EditorAttachment | undefined;
  let warnedAboutEditor = false;

  function warnAboutEditor(ctx: ExtensionContext) {
    if (warnedAboutEditor) return;
    warnedAboutEditor = true;
    ctx.ui.notify('Open sessions: keeping the editor exit behavior unchanged. Use /session-close to close this session.', 'warning');
  }

  function installEditor(ctx: ExtensionContext) {
    if (typeof ctx.ui.getEditorComponent !== 'function') {
      warnAboutEditor(ctx);
      return;
    }
    const previous = ctx.ui.getEditorComponent();
    if (attachment && attachment.observed === previous) {
      attachment.ctx = ctx;
      return;
    }
    const installed: EditorAttachment = { ctx };
    attachment = installed;
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const editor = (previous ? previous(tui, theme, keys) : new CustomEditor(tui, theme, keys, { embedWorkingStatus: true })) as CustomEditor;
      if (attachment !== installed || state.owner !== owner) return editor;
      // Pi publishes the outermost factory before invoking this chain.
      installed.observed = installed.ctx.ui.getEditorComponent();
      if (installed.editor === editor) return editor;
      installed.editor = editor;
      // A structural check works across Pi's extension-loader module boundaries.
      const exit = Object.getOwnPropertyDescriptor(editor, 'onCtrlD');
      if (!exit?.writable || exit.value !== undefined || typeof editor.focused !== 'boolean'
        || typeof editor.getText !== 'function' || typeof editor.isShowingAutocomplete !== 'function') {
        warnAboutEditor(installed.ctx);
        return editor;
      }
      editor.onCtrlD = () => {
        if (state.owner !== owner || attachment !== installed || installed.editor !== editor) return;
        const { ui } = installed.ctx;
        if (ui.getEditorComponent() !== installed.observed || !editor.focused
          || editor.getText() !== '' || editor.isShowingAutocomplete()) return;
        // A collision can suffix the command name. Leave the key inert rather
        // than sending slash text or invoking another extension.
        const commands = pi.getCommands().filter(({ name, source }) => name === closeCommand && source === 'extension');
        if (commands.length !== 1 || !isOwnExtensionPath(commands[0].sourceInfo?.path)) {
          ui.notify('Open sessions: Ctrl+D could not resolve /session-close.', 'warning');
          return;
        }
        // Use the command context for immediate idle shutdown and busy abort/wait.
        pi.sendUserMessage(closePrompt, { expandPromptTemplates: true });
      };
      return editor;
    });
  }

  function currentSession(ctx: ExtensionContext): State['active'] {
    // The command context may already be invalid after waiting through a replacement.
    if (state.owner !== owner || state.restoreRejected || !tracked || tracked !== state.active || ctx.mode !== 'tui') return;
    if (tracked.path === ctx.sessionManager.getSessionFile() && tracked.sessionId === ctx.sessionManager.getSessionId()) return tracked;
  }

  pi.on('session_start', (event, ctx) => {
    if (ctx.mode !== 'tui' || (state.owner && state.owner !== owner)) return;
    // Duplicate starts must not invalidate an already installed exit callback.
    state.owner = owner;
    tracked = closeIntent = undefined;
    if (state.restoreRejected) {
      ctx.shutdown();
      return;
    }
    const restoreToken = state.pendingToken;
    delete state.pendingToken;
    const restoring = restoreToken !== undefined;

    try {
      const path = ctx.sessionManager.getSessionFile();
      if (restoring && (!path || !restoreToken)) throw new Error('Missing session file or restore token');
      const registry = state.registry ??= new Registry(state.agentDir ??= resolveAgentDir());
      const previous = state.active;
      if (!path) {
        if (previous) registry.leave(previous.binding, { forget: true });
        delete state.active;
      } else {
        const sessionId = ctx.sessionManager.getSessionId();
        if (restoring || previous?.path !== path || previous.sessionId !== sessionId) {
          const binding = registry.bind(path, sessionId, {
            previous: previous?.binding, token: restoreToken, cwd: ctx.sessionManager.getCwd(),
          });
          if (!binding) throw new Error('Registry did not bind the session');
          state.active = { path, sessionId, binding };
        }
        tracked = state.active;
      }
    } catch (error) {
      if (restoring) {
        state.restoreRejected = true;
        // Do not include the admission token (even via an error from the registry).
        try {
          if (ctx.hasUI) ctx.ui.notify('Open sessions: restore startup rejected; closing Pi.', 'error');
        } finally {
          ctx.shutdown();
        }
      } else {
        // Pi has already switched. Don't leave the old viewer marked running
        // just because the new file can't be enrolled (e.g. a reused path).
        const previous = state.active;
        if (previous && state.registry && ['new', 'resume', 'fork'].includes(event.reason)) {
          try {
            state.registry.leave(previous.binding, { forget: previous.path !== ctx.sessionManager.getSessionFile() });
          } catch {
            state.registry.leave(previous.binding); // Prefer retaining membership to stale presence.
          }
          delete state.active;
        }
        if (ctx.hasUI) ctx.ui.notify(`Open sessions: could not track this session: ${errorMessage(error)}`, 'warning');
      }
    }
    if (ctx.hasUI && tracked) installEditor(ctx);
  });

  pi.on('session_shutdown', (event, ctx) => {
    if (ctx.mode !== 'tui' || state.owner !== owner) return;
    const forget = event.reason === 'quit' && !!closeIntent && closeIntent === currentSession(ctx);
    tracked = closeIntent = undefined;
    // Pi clears its editor factory when replacing the runtime. Invalidate this
    // attachment without reinstalling a predecessor or removing an outer wrapper.
    attachment = undefined;
    delete state.owner;
    // Reload/replacement tears down the runtime, not the process's binding.
    // A switch transfers the binding only once the replacement has started.
    if (event.reason !== 'quit') return;
    const { active, registry } = state;
    if (shared[stateKey] === state) delete shared[stateKey];
    try {
      if (active && registry) registry.leave(active.binding, { forget });
    } finally {
      registry?.close();
    }
  });

  pi.registerCommand(closeCommand, {
    description: 'Close Pi and remove this session from Open sessions if no other viewer remains',
    async handler(_args, ctx) {
      if (ctx.mode !== 'tui' || !ctx.hasUI || state.owner !== owner || closing || closeIntent) return;
      const session = currentSession(ctx);
      if (!session) {
        ctx.ui.notify('Open sessions: no tracked session to close. Use /quit to exit.', 'warning');
        return;
      }
      closing = true;
      try {
        if (!ctx.isIdle()) {
          ctx.abort();
          await ctx.waitForIdle();
        }
        if (currentSession(ctx) !== session || !ctx.isIdle()) return;
        // Only this binding may be forgotten, and only in quit cleanup.
        closeIntent = session;
        try {
          ctx.shutdown();
        } catch (error) {
          closeIntent = undefined;
          throw error;
        }
      } finally {
        closing = false;
      }
    },
  });

  pi.on('input', (event, ctx) => {
    // Resolved commands bypass input. A collision or deferred dispatch can
    // leave this text unresolved; never pass it to a template or model.
    if (event.text !== closePrompt || ctx.mode !== 'tui') return;
    if (event.source === 'interactive') {
      ctx.ui.notify(`Open sessions: could not resolve ${closePrompt}. Check autocomplete for the command name.`, 'warning');
    } else if (event.source !== 'extension') return;
    return { action: 'handled' };
  });

  pi.registerCommand('open-sessions', {
    description: 'List and restore open Pi sessions',
    async handler(_args, ctx) {
      const { registry, agentDir } = state;
      if (ctx.mode !== 'tui' || !ctx.hasUI || state.owner !== owner || state.restoreRejected) return;
      if (!registry || !agentDir) {
        ctx.ui.notify('Open sessions: the registry is unavailable.', 'error');
        return;
      }
      try {
        const rows = registry.list();
        if (!rows.length) {
          ctx.ui.notify('No open sessions.', 'info');
          return;
        }
        // Native select returns a label, so give even identical labels unique keys.
        const options = new Map(rows.map((row, i) => [`${i + 1}. ${formatSessionLabel(row)}`, row]));
        const choice = await ctx.ui.select('Open sessions', [restoreAllChoice, ...options.keys()]);
        if (choice === undefined || state.owner !== owner) return;
        const row = options.get(choice);
        if (choice !== restoreAllChoice && !row) return;
        if (row) {
          if (row.status !== 'not running') {
            ctx.ui.notify(formatSessionLabel(row), 'info');
            return;
          }
          const forget = 'Forget this entry (keep session file)';
          const action = await ctx.ui.select(errorMessage(row.path), row.unavailable ? [forget] : ['Open in Kitty', forget]);
          if (!action || state.owner !== owner) return;
          if (action === forget) {
            registry.forget(row.path, row.sessionId);
            ctx.ui.notify('Removed from open sessions. No session file was deleted.', 'info');
            return;
          }
        }
        const results = row ? [await restoreSession(row.path, { agentDir, expectedId: row.sessionId })] : await restoreAll({ agentDir });
        if (state.owner !== owner) return;
        if (!results.length) {
          ctx.ui.notify('No open sessions.', 'info');
          return;
        }
        for (const result of results) {
          ctx.ui.notify(
            result.status === 'acknowledged'
              ? `Restored ${errorMessage(result.path)}`
              : `${result.status}: ${errorMessage(result.path)} (${errorMessage(result.reason)})`,
            result.status === 'acknowledged' || result.alreadyRunning ? 'info' : 'warning',
          );
        }
      } catch (error) {
        if (state.owner === owner) ctx.ui.notify(`Open sessions: ${errorMessage(error)}`, 'error');
      }
    },
  });
}
