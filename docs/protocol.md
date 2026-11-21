# Protocol

The messages between the app and a daemon. One WebSocket per Mac, at `wss://<MagicDNS name>/` (root path), JSON text frames. Dictation audio uses binary frames.

## Connect

1. The app opens the socket and sends `hello`:
   ```json
   {"type":"hello","token":"…","app_version":"0.1.0","cursors":{"agent:cadence":71,"worker:14":20}}
   ```
2. The daemon checks the token. A bad or revoked token gets `{"type":"error","code":"unpaired"}` and the socket closes.
3. The daemon sends one `snapshot`: the full current state (below).
4. The daemon replays every event with a `seq` above each cursor, oldest first, as `event` frames.
5. Then it streams new `event` and `state` frames as they happen.

## Frames from the daemon

| Frame | Holds |
|---|---|
| `snapshot` | `machine`, `workspaces` (repos, checks, memory, providers, archived, pending ask), `tasks`, `prs` (files, state; diffs only on request), `plans` (every version), `plan_limits` (with read time), `usage` (agent spend), `settings` |
| `event` | One session-log line, exactly as stored (`seq`, `ts`, `session`, `type`, …) |
| `state` | `{entity, id, value}`: an upsert of one workspace, task, PR, plan, plan limit or setting. `value: null` removes it. Each plan version is its own entity, id `<plan id>:<version>` |
| `ack` | `{id, ok, error, result}` for a command. `result` is command-specific: `workspace.create` returns `{workspace}` (the new id, a slug of the name) |
| `dictation` | `{id, draft│final, text}`, or `{id, error}` when transcription fails |
| `delta` | `{session, turn, text}`: streamed text of the lead's reply while it is being written. Not stored and not replayed; the `assistant_text` event that follows replaces it |

State is held as entities, not rebuilt from events, because the app holds it that way. Entity fields follow the app's model types in `ios/Sources/Model.swift`; the TypeScript types in `daemon/src/contract/entities.ts` are the source both sides follow.

Ids are unique within one Mac only. The app keys every entity by the machine id plus the entity id.

Provider ids on the wire: `claude-code`, `codex`, `antigravity` for worker CLIs, and the pi-ai provider id (for example `deepseek`) for the lead. The app maps them to its `Provider` values. The inbox is derived in the app from this state, as it is today.

## Commands from the app

Every command is `{"type":"command","id":"<uuid from the phone>","cmd":"…","args":{…}}`. The daemon stores each `id`; a repeat gets the first result again. A command whose handler fails gets `ack` with `ok: false` and its `id` is not stored, so the app may retry it. Acks for different commands can arrive out of order. A command that queues on the iPhone while the Mac is away keeps its `id`.

| Command | Queues while away | Args |
|---|---|---|
| `chat.send` | Yes | `workspace`, `text`, `attachments` |
| `ask.answer` | Yes | `workspace`, `call` (the ask's `input.id`, as in `user_answer.ask`), `answers` (or `skipped`) |
| `approval.allow`, `approval.deny` | Yes | `task`, `call` (the approval's `input.id`), `note` (deny) |
| `task.note` | Yes | `task`, `text` |
| `pr.request_changes` | Yes | `pr`, `note`, `line_comments`, `provider` (a different one is a handoff) |
| `plan.start` | No | `plan`, `version` |
| `task.retry` | No | `task`, `note` |
| `task.stop` | No | `task` |
| `pr.merge` | No | `pr`, `method` (omit for the repo default) |
| `pr.close` | No | `pr` |
| `session.compact` | No | `workspace` |
| `workspace.create` | No | `name`, `source` (`github` repos, `new` repo, or `folder`), `agent_provider`, `worker_provider` |
| `workspace.update` | No | `workspace`, changed fields (memory, providers, check per repo, `context_limit` for the lead in tokens) |
| `workspace.archive` | No | `workspace`, `workers` (`stop` or `finish`) |
| `workspace.restore` | No | `workspace` |
| `workspace.delete` | No | `workspace`, `force` (after the unpushed-work check) |
| `repo.add`, `repo.remove` | No | `workspace`, `repo` |
| `settings.update` | No | `pushback`, default providers, `auto_rebase`, `max_workers` (per Mac, default 3) |
| `provider.connect`, `provider.disconnect` | No | `provider` |
| `apikey.set`, `apikey.remove` | No | `provider`, `key` (set only). The daemon stores it in the Keychain and answers with status only; the key never comes back |
| `pr.diff`, `task.transcript`, `evidence.get` | No (reads) | ids; the reply is an `ack`, then a `state` frame with entity `pr_diff`, `transcript` or `evidence` |
| `attachment.upload` | Yes, with its message | `id`, `name`, `type`, then binary chunks. An empty binary frame ends the upload; the `ack` follows |
| `device.revoke` | No | `device` (the app's own pairing). The daemon drops that token |
| `dictation.start`, `dictation.stop` | No | `id`, then 16 kHz mono binary frames |

"Queues while away" follows [connection-and-cache.md](connection-and-cache.md), "What waits and what needs the Mac".

## Pairing

- First Mac: `oasis pair` shows a 6-digit code in the terminal. The user types it in the app. The app sends `{"type":"pair","code":"…","device":"…"}`. The daemon answers `{"type":"paired","token":"…","machine":{"id":"mac-mini","model":"Mac mini","version":"0.1.0"}}`, or `{"type":"error","code":"bad_code"}`. Then the app sends `hello` with the token.
- Each further Mac: the app lists daemons found on the tailnet. Both screens show a code, and the user taps "The codes match".
- Codes last 5 minutes and work once. Three wrong codes close the socket. Tokens are stored hashed in the daemon's database. `oasis pair --list` and `--revoke` manage them on the Mac.
- Revoking in the app removes the token, cache and that Mac's workspaces from the phone, and tells the daemon to drop the token if it can reach it.
- The daemon listens on localhost only. `tailscale serve` publishes it to the tailnet over HTTPS and WSS with the Mac's MagicDNS certificate, so iOS gets TLS without exceptions and nothing is reachable outside the tailnet.
