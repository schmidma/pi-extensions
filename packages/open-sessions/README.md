# Open sessions

Keep a list of the interactive Pi sessions you want to come back to. In a tracked session, use `/session-close` to exit Pi and remove the session from the list if no other viewer is running. It never deletes the transcript. If the agent is busy, the command aborts the run and waits for it to settle before exiting. Use `/quit` or double Ctrl+C to exit and keep the session on the list; closing the terminal or losing the process also keeps it. A successful `/new`, `/resume`, or `/fork` updates the list; cancelling or reloading does not.

## Setup

Use Linux with local storage supporting SQLite and `flock`, util-linux `flock` on PATH, and Node 22.13+ with built-in `node:sqlite` available (unflagged). Restoring also needs a graphical desktop with `kitty` and `pi` on PATH. From the checkout root:

```sh
pi install "$(pwd)/packages/open-sessions"
```

Enable it globally so it sees **every interactive viewer**, including manual opens in different projects. Reload existing TUIs or start new ones. If you disable or remove this extension, restart Pi: `/reload` alone does not release its viewer lock. Print, JSON, RPC and pathless (`--no-session`) sessions are not enrolled.

No Pi core patch is needed. To use Ctrl+D as a shortcut for `/session-close`, add this entry to `~/.pi/agent/keybindings.json` (or `keybindings.json` in your custom agent directory), then reload or restart Pi:

```json
{
  "app.exit": []
}
```

Ctrl+D runs `/session-close` from an empty main prompt and does nothing when the prompt contains text. Use Delete to delete forward. Disabling `app.exit` is user-wide: Ctrl+D will no longer quit Pi where this extension is not loaded.

## List and restore

In Pi, `/open-sessions` shows running and stopped sessions. Select a stopped session and **Open in Kitty**, choose **Restore all stopped sessions**, or **Forget** an inactive entry. Forget removes only the list entry, not the transcript. It refuses live sessions and pending restores.

Without any Pi running, from the checkout root:

```sh
cli=packages/open-sessions/bin/open-sessions.mjs
node "$cli" list
node "$cli" open '/absolute/path/to/session.jsonl'
node "$cli" restore-all
node "$cli" forget '/absolute/path/to/session.jsonl'
```

Restore opens one Kitty OS window per eligible session, starts Pi in the cwd from its native session header, and resumes the exact absolute file. It does not send a prompt or replay tools. Already-running sessions are skipped. `acknowledged` means the extension in the new viewer confirmed startup. `pending` means no confirmation yet: check the window (including any native trust dialog) or run `list`. A queued request expires after 30 seconds; an admitted request stays reserved during startup, even if startup takes longer. Closing the window releases its locks. A manual viewer can supersede a pending restore. The CLI returns nonzero for unavailable, pending or failed opens, including partial failure in a batch.

## Storage and limits

List membership and restore coordination live under `<agentDir>/data/open-sessions`, by default `~/.pi/agent/data/open-sessions` (`PI_CODING_AGENT_DIR` overrides the agent directory). Do not replace the lock files while Pi or a restore is running. Presence is a process-held lock, not a PID, timer or reboot classification. Only viewers with this extension enabled are visible.

A new TUI is listed as soon as Pi allocates its path. Until Pi actually writes that file, it cannot be restored. Missing files, paths that redirect, changed session IDs and unavailable working directories stay listed; there is no fallback to a fresh conversation. Identity is the canonical file path and Pi session ID, not an inode or fingerprint of the project directory. A directory recreated at the same cwd path is considered available.

Pi's native session file remains the source of history, model, and thinking level. There is no text-file import, draft recovery, layout capture or background service.
