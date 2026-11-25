# Terminal UI

Typing `oasis` opens a keyboard-driven terminal UI: setup on a new Mac, then a small admin portal. It is a second client of the daemon, beside the iPhone app. It pairs as a local device and speaks the same protocol ([../docs/protocol.md](../docs/protocol.md)), so nothing in the daemon is terminal-only.

Plain and functional. No mouse. Arrow keys and Enter, Esc goes back, `/` filters a list, `q` quits.

## First run: setup

Steps, in order. Each can be re-entered later from Settings.

1. **Checks.** Node, git, `gh`, Tailscale, each worker CLI (installed, signed in), Docker (optional).
2. **Folders.** `~/.oasis` and `~/Oasis`.
3. **Lead agent.**
   - Provider: every pi-ai provider (43 today), filterable. Each row shows its auth: `key` or `env`. A provider with no key login (sign-in only) is not listed: Oasis's own agent takes API keys only.
   - Model: that provider's models with context window, max output and price per 1M tokens (in · cached · out). The default is marked.
   - Auth: an API key (hidden input, stored in the Keychain under the provider id). No browser sign-in: subscriptions run in their own CLIs. Checked live once: for DeepSeek, the balance call.
   - Compaction limit in tokens. Default 80% of the model's window.
4. **Other keys.** Groq for dictation. Optional.
5. **Workers.** Default worker CLI (Antigravity by default) and max workers per Mac (3).
6. **Tailscale and autostart.** Check Tailscale runs (offer "Check again"), show this Mac's tailnet name for the iPhone; offer the launchd agent. `oasis pair` stays as a fallback.

## Home

```
oasis · daemon running · 1 device · lead deepseek/deepseek-flash
> Chat with the lead
  Workspaces
  Tasks
  Settings
  Logs
  Quit
```

- **Chat with the lead:** pick a workspace, then a chat view: the lead's streamed reply (`delta`), tool rows, ask cards and approval cards answered with the keyboard, plan cards with Start. Worker cards update in place.
- **Workspaces:** create (GitHub repo, new repo, folder), add or remove repos, set a repo's check, archive, delete (with the unpushed-work check).
- **Tasks:** list with status; open one for its transcript; Stop, Retry, note.
- **Settings:** lead (provider, model, compaction), keys (list, set, remove; status only, never the value), default worker CLI, max workers, pushback, auto-rebase, devices (pair, list, revoke), autostart, update.
- **Logs:** follow the event log, filter by session.

Everything here is also reachable as a plain subcommand for scripts (`oasis status`, `oasis pair`, `oasis logs`, …).

## Checking a worker CLI

Two levels:

- **At setup and in Settings:** a local probe that costs no model call. Claude Code `claude auth status`, Codex `codex login status` (both exit 0 when signed in), Antigravity `agy -p /usage --output-format json` (quota rows only when signed in).
- **Proof:** the first real task. A probe can pass while a token has expired (Claude Code has reported a sign-in failure as `result: success`), so each adapter also detects sign-in errors in the stream and marks the task with a sign-in error.

## Later: more worker harnesses

Workers stay behind one adapter interface. Candidates to add, each checked at build time for a headless JSON stream or ACP (Agent Client Protocol) support: Gemini CLI, OpenCode, Cursor CLI, GitHub Copilot CLI, Goose, Amp, Kimi CLI, Qwen Code, Aider, Factory Droid. Where a harness speaks ACP, a generic ACP adapter (built from the Antigravity one) should cover it with only a config entry: command, auth probe, auto-mode name, limit source.
