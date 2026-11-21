# Daemon

The backend that runs on each Mac. It owns workspaces, runs the agent loop, drives worker CLIs, keeps the session logs, and serves the iPhone over Tailscale. Not built yet; this file is the starting brief.

The app's behavior is already designed and running on mock data in `../ios`. The daemon's job is to make each mocked flow real without changing what the app shows. [../docs/session-projection.md](../docs/session-projection.md) and [../docs/connection-and-cache.md](../docs/connection-and-cache.md) are the contract.

## What it owns

| Area | Responsibility | Spec |
|---|---|---|
| Workspaces | A folder on this Mac with one or more repos, a check command per repo, memory notes, an agent and a default worker provider. Create, archive, restore, delete with a git safety check, add and remove repos | `ios/Sources/WorkspaceManagement.swift` |
| Agent session | One per workspace (`agent:<workspace>`). Oasis owns this loop and calls a model API directly. It reads, plans, asks you (`oasis.ask_user`), proposes plans, starts and messages workers, merges, hands off | session-projection.md, "Agent events in the chat" |
| Worker sessions | One per task (`worker:<task>`). A vendor CLI (Claude Code, Codex, Antigravity) in its own git worktree, in auto mode. An adapter per vendor maps its output to one worker event schema; the raw vendor log is kept | session-projection.md, "Worker events" and "Worker transcripts across vendors" |
| Approvals | A worker blocked by auto mode tries other ways, then reports `approval_needed`. The agent escalates it as `oasis.request_approval`. Allow once runs one command; a deny note becomes the worker's next instruction. No standing rules | session-projection.md, "Worker approvals" |
| Checks and PRs | Runs each repo's check command on a worker's branch, opens and updates PRs, merges with the chosen method, rebases other open PRs after a merge, closes PRs | `ios/Sources/TaskReview.swift` |
| Session log | Append-only events per session with `seq`, `ts`, `session`, `type`. Anything a model sees must be in the log. The app replays from its last `seq` | [../docs/cadence-agent-session.jsonl](../docs/cadence-agent-session.jsonl) |
| Compaction | Summarizes an idle agent session after 10 to 15 minutes, while the prompt cache is warm | session-projection.md, `compacted` |
| Plan limits | Reads each CLI plan's quota windows (share used, reset time) and stores them with the read time | connection-and-cache.md, "Plan limits" |
| Dictation | Receives 16 kHz mono audio, transcribes with Groq Whisper `whisper-large-v3-turbo` through a key pool, sends drafts and a final text. Keys never leave the Mac | connection-and-cache.md, "Dictation" |
| Attachments | Stores uploads with the session; `user_message` references them by id | connection-and-cache.md, "Attachments" |

## Interface to the app

- One WebSocket at the Mac's Tailscale MagicDNS name. Nothing on the public internet.
- On connect, the app sends its last `seq` per session; the daemon replays newer events, then streams.
- Pairing: the Mac shows a code, the app confirms it, the daemon issues a token. Each Mac pairs on its own; the app can revoke one.
- Writes from the app (messages, answers, approvals, notes, change requests, merge, Start) arrive as commands. Commands that change state must be safe to receive after the app was offline, because the app queues some of them.
- Push notifications are deferred; they need a paid Apple developer account.

## Open decisions

These are not decided. Settle each with the user before building on it.

1. Language and runtime for the daemon.
2. How it stays running on the Mac (for example a launchd agent) and how it updates.
3. Storage: session logs as JSONL files, SQLite, or both.
4. Which model API and model the agent loop uses, and how its cost is tracked.
5. The exact command set and message format on the WebSocket.
6. For each vendor CLI: which headless output mode the adapter reads, and where its plan-limit numbers come from. Claude Code has a JSON stream mode; Codex has a JSON exec mode and session logs; no headless JSON output is known for Antigravity yet.
7. What to take from the old harness at `~/Workspace/oasis` (reference only), such as the Groq key pool in `oasis-plugins/groq-voice`.

## Suggested first milestone

Make one workspace real end to end on mac-mini: pair the app, open a workspace, send a message, stream the agent's reply from the session log, and see it in the app. Workers, approvals and PRs come after.
