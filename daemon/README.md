# Daemon

The backend that runs on each Mac. It owns workspaces, runs the agent loop, drives worker CLIs, keeps the session logs, and serves the iPhone over Tailscale. Not built yet; this file is the starting brief.

Specs in this folder: [agent-loop.md](agent-loop.md) (the lead agent), [workers.md](workers.md) (tasks, adapters, checks, approvals, PRs), [playbooks.md](playbooks.md) (task-type playbooks and the shared skills home from the agent-kit repo; spec) and [build-plan.md](build-plan.md) (parallel streams, milestones, effort). The wire format is [../docs/protocol.md](../docs/protocol.md).

The app's behavior is already designed and running on mock data in `../ios`. The daemon's job is to make each mocked flow real without changing what the app shows. [../docs/session-projection.md](../docs/session-projection.md) and [../docs/connection-and-cache.md](../docs/connection-and-cache.md) are the contract.

## What it owns

| Area | Responsibility | Spec |
|---|---|---|
| Workspaces | A folder on this Mac with one or more repos, a check command per repo, memory notes, an agent and a default worker provider. Create, archive, restore, delete with a git safety check, add and remove repos | `ios/Sources/WorkspaceManagement.swift` |
| Agent session | One per workspace (`agent:<workspace>`). It runs on Oasis's own loop over a model API (pi-ai), or on a worker CLI's runtime and sign-in with Oasis's tools over MCP (agent-loop.md, "Vendor lead"; the default when Claude Code is signed in). It reads, plans, asks you (`oasis.ask_user`), proposes plans, starts and messages workers, merges, hands off | session-projection.md, "Agent events in the chat" |
| Worker sessions | One per task (`worker:<task>`). A vendor CLI (Claude Code, Codex, Antigravity) in its own git worktree, in auto mode. An adapter per vendor maps its output to one worker event schema; the raw vendor log is kept | session-projection.md, "Worker events" and "Worker transcripts across vendors" |
| Approvals | A worker blocked by auto mode tries other ways, then reports `approval_needed`. The agent escalates it as `oasis.request_approval`. Allow once runs one command; a deny note becomes the worker's next instruction. No standing rules | session-projection.md, "Worker approvals" |
| Checks and PRs | Runs each repo's check command on a worker's branch, opens and updates PRs, merges with the chosen method, rebases other open PRs after a merge, closes PRs | `ios/Sources/TaskReview.swift` |
| Session log | Append-only events per session with `seq`, `ts`, `session`, `type`. Anything a model sees must be in the log. The app replays from its last `seq` | [../docs/cadence-agent-session.jsonl](../docs/cadence-agent-session.jsonl) |
| Compaction | Two tiers: prune old tool output at 50% of the context limit (no model call), then a rolling summary at 80%; also after 1 hour idle. Decisions are logged apart and survive both | session-projection.md, `compacted` |
| Plan limits | Reads each CLI plan's quota windows (share used, reset time) and stores them with the read time | connection-and-cache.md, "Plan limits" |
| Dictation | Receives 16 kHz mono audio, transcribes with Groq Whisper `whisper-large-v3-turbo` through a key pool, sends drafts and a final text. Keys never leave the Mac | connection-and-cache.md, "Dictation" |
| Environment | Per-repo manifest `.oasis/env.yml` (names only), a vault of values, approvals bound to the command text, `oasis run` for profiles, redaction of every vault value in logs and run output | environment.md |
| Attachments | Stores uploads; `user_message` references them by id; the lead sees text, images and saved paths (agent-loop.md, "Attachments") | connection-and-cache.md, "Attachments" |

## Agents off

Since 2026-11-25 this build runs with `AGENTS_ON = false` (`src/contract/common.ts`). Oasis is a machine manager only. No lead or worker runs. The agent and worker code, tests and contract stay, so turning the constant back on brings them back.

- The snapshot's `machine.agents` is `false`. The app hides the composer, the inbox, tasks, plans and worker settings.
- Every command in `AGENT_COMMANDS` is refused with `agents_off`. Workspaces, repos, PR reads, merges, settings, `refresh` and the setup checks still work.
- Tasks and lead sessions are not recovered at start. Old logs stay on disk.
- The vendor CLIs are still probed: installed, signed in, account, plan and models (`worker_clis`). Their usage windows still show in `plan_limits`. Claude Code's come from `claude -p /usage` (`src/workers/claudeUsage.ts`), which runs no model; Antigravity's from `agy -p /usage`.

## Machine manager

The setup guide is part of `readiness` (`setupChecks()` in `src/daemon/readiness.ts`). Each check says what is missing and the step that fixes it. They come first in the list:

| Id | ok when | Hint |
|---|---|---|
| `github` | `gh` is installed and signed in (`github_login`) | `brew install gh`, then `gh auth login` |
| `xcode` | Xcode is installed with at least one iOS simulator (`warn` otherwise: only iOS work needs it) | App Store install, `xcode-select`, add a simulator |
| `claude-code` | `claude` is installed and signed in | `npm i -g @anthropic-ai/claude-code`, `claude auth login` |
| `antigravity` | `agy` is installed and signed in | install Antigravity, sign in |

The vendor checks follow `ACTIVE_PROVIDERS`; a vendor added there gets a check once it has a `VENDOR_SETUP` entry. With agents off, `keychain` (the lead's key) and `skills` are left out. Workspaces and their GitHub repos are managed as before.

## Interface to the app

- One WebSocket on `127.0.0.1:7878` and on the Mac's Tailscale IPv4, port 7878. Nothing on the public internet, no `tailscale serve`.
- On connect, the app sends its last `seq` per session; the daemon replays newer events, then streams.
- Login: the tailnet is the login. The daemon asks `tailscale whois` who is calling and accepts only the owner of this Mac's Tailscale user; `hello` needs no token. Loopback still needs a token (the terminal UI). `oasis pair` stays as a fallback code. See `docs/protocol.md`.
- Writes from the app (messages, answers, approvals, notes, change requests, merge, Start) arrive as commands. Commands that change state must be safe to receive after the app was offline, because the app queues some of them.
- Push notifications go from the Mac straight to APNs, off by default until an APNs key is set up: [push.md](push.md).

## Secrets

- Provider keys, `gh` tokens and pairing tokens live in the macOS Keychain or, for tokens, hashed in SQLite. Never in a file, a log or git.
- A worker gets secrets only as environment variables the daemon sets at launch, never in its brief, its prompt or a permission rule. CLIs copy prompts and rules into their own logs.
- Workers run in the vendor's own harness with the user's own setup (hooks, skills, plugins, MCP servers, memory). Oasis adds its sandbox, MCP server and brief on top.
- Before any event, tool result or raw vendor log is stored, the daemon replaces known secret values and common secret shapes (API keys, tokens, connection strings with passwords) with `[redacted]`.
- Oasis keeps its own folders: `~/.oasis` for the daemon (database, logs, browser, SearXNG) and `~/Oasis` for workspaces. A fresh Mac starts clean.

## Decisions

Settled with the user on 2026-11-21.

1. **Language and runtime.** TypeScript on Node 25, one package, no monorepo.
2. **Install, run and update.** One `oasis` command manages everything; nobody edits launchd files by hand.
   - Install: `git clone`, then `./install.sh`. It builds the daemon and puts `oasis` on the PATH. A one-line `curl` install comes once the repo has a GitHub remote.
   - Typing `oasis` on a Mac that is not set up starts a step-by-step terminal setup: check Node, `gh`, Tailscale and each CLI's login; store provider keys in the Keychain; turn on autostart; check Tailscale and show the name to type on the iPhone. After setup, bare `oasis` shows status.
   - Commands: `oasis setup`, `start`, `stop`, `restart`, `status`, `logs`, `pair`, `update`, `autostart on|off`.
   - Always-on Mac: `keep_awake` (default `while_working`) holds `caffeinate -i -w <daemon pid>` so the Mac does not idle-sleep; readiness checks (sleep, autorestart after power loss, Tailscale, Keychain, autostart) show in the app's Mac page and `oasis` Settings. Setup prints the `sudo pmset` hints; the daemon never runs sudo.
   - Autostart and restart after a crash use a per-user launchd agent, which `oasis autostart` writes and loads. macOS offers no other supported way.
   - `oasis update` builds the new version into an idle slot beside the live one, then switches and restarts. A failed build leaves the running daemon alone. The design follows the old fork's `scripts/app-channel.mjs`; the code is new.
3. **Storage.** SQLite only, in one file per Mac (`node:sqlite`, with `better-sqlite3` as the fallback).
   - An append-only `events` table is the session log. Workspace, task, PR, pairing and command-id tables live in the same file.
   - A command writes its id, its events and its state change in one transaction, so a command resent after the app was offline applies once.
   - Large items are files referenced by id: full tool output, attachments, raw vendor logs, and opaque thinking replay data.
   - `oasis logs <session>` prints the log as JSONL; `-f` follows it. The wire format stays JSONL lines as in the example log.
4. **Model API for the agent loop.** Any provider, through the public `@earendil-works/pi-ai` npm library, with `@earendil-works/pi-agent-core` for the loop (both MIT, exact pinned versions). DeepSeek is the first provider, on `deepseek-flash` in pi-ai's catalog. Oasis's own loop takes API keys only; subscriptions run only in their vendor CLIs. Usage is tracked as money for API providers and as plan windows for vendor leads. Details in [agent-loop.md](agent-loop.md).
5. **WebSocket format.** JSON text frames.
   - The app opens with `hello {token, cursors: {<session>: <seq>}}`. The daemon replays newer events, then streams. An event frame is a log line exactly as stored.
   - Commands are `{id, cmd, args}`, with a UUID made on the phone. The daemon de-duplicates by `id` and answers `ack {id, ok, error}`.
6. **Vendor CLIs.** Checked on this Mac on 2026-11-21:

   | | Claude Code 2.1.302 | Codex 0.147.0 | Antigravity `agy` 1.2.15 (ACP for workers) |
   |---|---|---|---|
   | Headless mode | `claude -p --output-format stream-json --verbose` (not yet run: the login had expired) | `codex exec --json`, stdin closed (`< /dev/null`) or it waits forever | `agy -p --output-format stream-json` |
   | Events | stream-json messages | `thread.*`, `turn.*`, `item.*`; usage on `turn.completed` | `init`, `step_update` (text deltas, tool steps, usage per step), `result` |
   | Thinking text | Thinking blocks, often summarized | None: encrypted reasoning only | None: token count only |
   | Plan limits | `rate_limit_event` in the stream (found in the program, not yet seen live) | `rate_limits` in `~/.codex/sessions` logs: percent used, window minutes, reset time | Fetched inside the CLI but never printed |
   | Resume | `--resume` | `codex exec resume <id>` | `--conversation <id>` |

   - Claude Code reported a failed login as `result: success` with an error text; the adapter must detect it.
   - Workers keep the user's own hooks, skills and plugins; Claude Code runs with `--setting-sources user,project,local`.
   - Antigravity workers run over `agy acp`, because `-p` checks the Auto mode flag before loading it and always falls back to default mode. Over ACP, Auto mode works. Claude Code's auto mode let a write outside the worktree through, so its workers run with Claude Code's sandbox on. Details in [workers.md](workers.md).
7. **Old fork.** Port `oasis-plugins/groq-voice/src/pool.js` (the key pool and `retryAfterSeconds`). Take nothing else; the fork can then be archived.

## Suggested first milestone

Make one workspace real end to end on mac-mini: pair the app, open a workspace, send a message, stream the agent's reply from the session log, and see it in the app. Workers, approvals and PRs come after.
