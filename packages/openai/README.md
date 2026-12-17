# OpenAI

`/fast auto` requests priority processing for OpenAI Codex only when at least
2 banked resets remain. It never redeems a reset. If the count is unavailable,
requests use standard processing. The fast indicator appears only when the
current model will request priority.

Auto checks the balance at session start and before Codex requests, reusing
results for 60 seconds. `/usage` refreshes the balance immediately and shows
Codex usage limits. Both require an OpenAI Codex login via `/login`.

- `/fast status` shows the current mode and, in Codex auto mode, the reset count.
- `/fast on` and `/fast off` override auto for supported OpenAI and Codex APIs.
- `/fast` or `/fast toggle` switches to the opposite manual setting.

Fast mode defaults to off. Pi saves the selected mode in
`~/.pi/agent/openai-fast-mode.json` (for example, `{ "mode": "auto" }`).

Paths follow the [agent-directory convention](../../README.md).
