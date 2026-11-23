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
| `snapshot` | `machine`, `workspaces` (repos, checks, memory, providers, `worker_models`, archived, pending ask), `tasks` (with `model`, the worker model the task ran with; absent = the CLI's default), `prs` (files, state; diffs only on request), `plans` (every version), `plan_limits` (with read time), `usage` (agent spend: balance, `cost_today`, `cost_7d_avg`, `tokens_today`, `tokens_in_today`, `tokens_out_today` since local midnight, `cache_hit_ratio`), `settings` (including `push_enabled` and `push: {configured, enabled, sandbox}`, status only, `agent_provider`, `agent_model`, `api_keys`, `context_limit` and `worker_models`), `lead_catalog` (the lead's providers: `id`, `name`, `billing` (`subscription` when a sign-in is stored, else `api`), `ready` (a key or sign-in is stored on the Mac), and `models` with `id`, `name` and `window`, the full context window in tokens, from pi-ai's catalog), `worker_clis` (one per worker CLI: `provider` (`claude-code`, `codex`, `antigravity`), `installed`, `version?`, `signed_in`, `account?`, `plan?` as the CLI itself reports it, `hint?` when signed out, `models?` (`{id, name}` per model the CLI can run on: `agy models`, Codex's own `models_cache.json` entries it lists plus the `model` in its `config.toml`, and for Claude Code the aliases `opus`, `sonnet`, `haiku`; none is invented, and the app adds its own "CLI default" row = no flag), `current_model?` (Codex's configured model), `checked_at`) |
| `event` | One session-log line, exactly as stored (`seq`, `ts`, `session`, `type`, …) |
| `state` | `{entity, id, value}`: an upsert of one workspace, task, PR, plan, plan limit or setting (or a read's reply: `pr_diff`, `transcript`, `evidence`, `repo_overview`, `repo_prs`, `gh_pr`), or the `lead_catalog` (id `global`, `{providers}`; sent again when a key changes), or one `worker_cli` (id = provider; sent when its status changes). `value: null` removes it. Each plan version is its own entity, id `<plan id>:<version>` |
| `ack` | `{id, ok, error, result}` for a command. `result` is command-specific: `workspace.create` returns `{workspace}` (the new id, a slug of the name) |
| `dictation` | `{id, draft}` (the latest 10 s, about every 1.5 s), `{id, final}` (the whole recording, once, after `dictation.stop`), or `{id, error}` (a code) when transcription fails. `text` is the string itself |
| `delta` | `{session, turn, text}`: `text` is one chunk of the lead's reply while it is being written; the app appends chunks in order to the turn's text. Not stored and not replayed; the `assistant_text` event that follows replaces the streamed text |

State is held as entities, not rebuilt from events, because the app holds it that way. Entity fields follow the app's model types in `ios/Sources/Model.swift`; the TypeScript types in `daemon/src/contract/entities.ts` are the source both sides follow.

Ids are unique within one Mac only. The app keys every entity by the machine id plus the entity id.

Provider ids on the wire: `claude-code`, `codex`, `antigravity` for worker CLIs, and the pi-ai provider id (for example `deepseek`) for the lead. The app maps them to its `Provider` values.

The lead's model is a separate field: `agent_model` (a pi-ai model id) on a workspace and in settings, next to `agent_provider`. Absent means the provider's default; for `deepseek` that is `deepseek-flash` (DeepSeek V4.1 Flash). Changing `agent_provider` without `agent_model` clears the model. A workspace's own model wins; settings' `agent_model` applies to a workspace on the same provider that has none. The inbox is derived in the app from this state, as it is today.

## Commands from the app

Every command is `{"type":"command","id":"<uuid from the phone>","cmd":"…","args":{…}}`. The daemon stores each `id`; a repeat gets the first result again. A command whose handler fails gets `ack` with `ok: false` and its `id` is not stored, so the app may retry it. Acks for different commands can arrive out of order. A command that queues on the iPhone while the Mac is away keeps its `id`.

| Command | Queues while away | Args |
|---|---|---|
| `chat.send` | Yes | `workspace`, `text` (may be empty when `attachments` is not), `attachments` (ids of files already sent with `attachment.upload`: at most 10, each at most 20 MB; an id that was never uploaded, too many, or a file over the limit fails the command with an `ack` error and logs nothing). The `user_message` event keeps the ids only; see "Attachments" below |
| `ask.answer` | Yes | `workspace`, `call` (the ask's `input.id`, as in `user_answer.ask`), `answers` (or `skipped`). For an `oasis.propose_memory` call, `call` is its `input.id`, `answers: [{text}]` saves that text (the user's edit) to the workspace `memory` list and `skipped: true` discards the note. Either way the daemon logs `user_answer`, answers the tool call, and a save sends the updated `workspace` state |
| `approval.allow`, `approval.deny` | Yes | `task`, `call` (the approval's `input.id`), `note` (deny) |
| `task.note` | Yes | `task`, `text` |
| `pr.request_changes` | Yes | `pr`, `note`, `line_comments`, `provider` (a different one is a handoff) |
| `plan.start` | No | `plan`, `version`, `model` (optional: the worker model for this plan's tasks that run on the workspace's default CLI; stored on the plan as `worker_model`; the lead's own `model` on `oasis.start_worker` wins) |
| `task.retry` | No | `task`, `note`, `model` (optional: run the retry on this model; `""` returns to the workspace default; absent keeps the task's model) |
| `task.stop` | No | `task` |
| `pr.merge` | No | `pr`, `method` (omit for the repo default) |
| `pr.close` | No | `pr`, `delete_branch` (default off: also removes the worktree, the local branch and the branch on GitHub) |
| `session.compact` | No | `workspace` (prune, then summarize; the ack result is the `compacted` event) |
| `decision.update` | No | `workspace`, `id`, `status` (`active` or `retired`), `note` (optional). Appends a `decision_updated` event; unchanged status with no note is a no-op; an unknown id is an error. Only the user sends it |
| `workspace.create` | No | `name`, `source` (`github` repos, `new` repo, or `folder`), `agent_provider`, `agent_model` (optional), `worker_provider` |
| `workspace.update` | No | `workspace`, changed fields (memory, providers, `agent_model`, check per repo, `context_limit` for the lead in tokens, `null` clears it; the lead reads it before each request, `worker_models`: `{<provider>: <model id> | null}`, the default worker model per CLI, merged per provider, `null` clears one; a model id is one plain token and never starts with `-`) |
| `workspace.archive` | No | `workspace`, `workers` (`stop` or `finish`) |
| `workspace.restore` | No | `workspace` |
| `workspace.delete` | No | `workspace`, `force` (after the unpushed-work check) |
| `repo.add`, `repo.remove` | No | `workspace`, `repo` |
| `settings.update` | No | `pushback`, default providers, `agent_model`, `context_limit` (the lead's default in tokens, `null` clears it; a workspace's own limit wins), `worker_models` (`{<provider>: <model id> | null}`, the Mac-wide default worker model per CLI, merged per provider, `null` clears one; a workspace default wins; same id rule as above), `auto_rebase`, `max_workers` (per Mac, default 3), `compact_prune_ratio` (default 0.5; old tool output is stubbed at this share of the context limit), `compact_summary_ratio` (default 0.8; must be above the prune ratio; both in (0, 1]), `compact_keep_turns` (default 10; 2 to 100), `compact_model` (`provider/model` for the summary; `null` or empty = the lead's model), `decisions_export` (default off; workers keep `docs/decisions.md` in their PRs), `lead_can_merge` (default off), `push_enabled` (default off: the Mac sends push notifications through APNs when no app is connected; see [../daemon/push.md](../daemon/push.md)), `delete_branch` (default on: after a merge, remove the task's worktree, local branch and GitHub branch; the result says `branch_deleted` and lists what it `kept`) |
| `provider.connect`, `provider.disconnect` | No | `provider` |
| `apikey.set`, `apikey.remove` | No | `provider`, `key` (set only). The daemon stores it in the Keychain and answers with status only; the key never comes back. Status lands in `settings.api_keys` as `{<provider>: {set, updated_at}}`, sent as a `setting` upsert (id `global`). The balance is in `usage.balance` |
| `push.register` | No | `token` (the app's APNs device token, hex), `environment` (`development` or `production`). The daemon stores it for the pairing it came in on and forgets it when the pairing is revoked or APNs answers 410. The app sends it after the user turns notifications on, and again when iOS issues a new token |
| `push.configure` | No | The Mac's APNs setup, sent by the terminal UI only (any other client is refused): `key` (the .p8 text, stored in the Keychain only), `key_id`, `team_id`, `bundle_id` (default `dev.oasis.stub`), `sandbox` (default true), `remove` (deletes the key and the setup). The answer and the `settings.push` status never carry a key or an id |
| `repo.overview` | No (read) | `workspace`, `repo` (the repo id, `owner/name`), `fresh` (skip the 30 s cache). The reply is an `ack`, then a `state` frame with entity `repo_overview`, id `<workspace>\|<repo>`: `status` (`branch`, `upstream?`, `ahead`, `behind`, `clean`, `staged`, `unstaged`, `untracked`, `conflicted`, from `git status --porcelain=v2 --branch`), `prs` (the newest 5 open PRs from every author: `number`, `title`, `author`, `state`, `draft`, `branch`, `updated_at`, `checks?`, `review?`, `url`, and `oasis_pr` / `oasis_task` when an Oasis task opened it, matched by GitHub number or head branch), `counts` (`open`, `merged`, `closed`), `branches` (local and remote: `name`, `sha`, `subject`, `date`, `ahead` / `behind` the default branch, `presence` `both│local│remote`, `is_default`, `current`, `pr?`, `oasis_pr?`, `oasis_task?`), `commits` (the last 10 on `commits_from`: `sha`, `subject`, `author`, `date`), `commits_from` (`origin/<default>` when that ref exists, else the local default; nothing is fetched), `default_behind` (commits the local default branch lacks from `origin/<default>`), `default_branch`, `github`, `github_error?` (gh failed or signed out: the git parts are still filled), `url?`, `read_at`. A repo with no remote has no PRs and no `url` |
| `repo.prs` | No (read) | `workspace`, `repo`, `state` (`open│merged│closed`), `cursor?` (omit for the first page), `fresh`. Reply: `state` frame, entity `repo_prs`, id `<workspace>\|<repo>\|<state>\|<cursor or 0>`: `prs` (20 rows as above, newest first), `next_cursor?` (absent on the last page), `read_at`. gh has no offset, so the cursor is the count already sent and the daemon lists up to cursor + 21 rows |
| `pr.view` | No (read) | `workspace`, `repo`, `number` (the GitHub number), `fresh`. Reply: `state` frame, entity `gh_pr`, id `<workspace>\|<repo>\|<number>`: the PR row plus `base`, `body`, `created_at`, `additions`, `deletions`, `files` (`path`, `added`, `removed`), `check_runs` (`name`, `result`, `url?`), `reviews` (`author`, `state`, `at?`), `read_at`. Works for any PR on the repo. Merge and close by GitHub number are not supported: `pr.merge` and `pr.close` take the Oasis PR id, so a PR no Oasis task opened is read-only in the app (open it on GitHub) |
| `pr.diff`, `task.transcript`, `evidence.get` | No (reads) | ids; the reply is an `ack`, then a `state` frame with entity `pr_diff`, `transcript` or `evidence`. `pr.diff` on a local reviewed branch is `git diff base...branch`. `evidence.get` items are the worker's `check` events plus the latest description's `evidence` events; a screenshot item carries `data` (base64) and `mime` |
| `attachment.upload` | Yes, with its message | `id` (the app's own lowercase UUID; letters, digits, `.`, `_`, `-`), `name`, `type` (MIME), then binary chunks in any size. An empty binary frame ends the upload, and so does any other text frame from the app, so the app sends nothing else between the command and the empty frame. The `ack` follows the end of the upload: `ok: false` with `attachment too large (max 20 MB)` or `attachment id already exists` (the app counts that one as done). Stored on the Mac in `<data dir>/attachments/<id>` with `<id>.json` (`id`, `name`, `type`, `bytes`) |
| `device.revoke` | No | `device` (the app's own pairing). The daemon drops that token |
| `refresh` | No | `what` (optional: any of `limits`, `worker_clis`, `prs`, `balance`, `repos`; default all; `repos` drops the 30 s cache of the three repo reads, and the app then re-sends them). The daemon re-reads those now, then acks `{ok, refreshed, skipped}`; the new values go out as normal `state` frames. A kind it read less than 20 s ago is `skipped` (still ok). The app sends it when it comes to the front and on pull to refresh. The daemon also re-reads plan limits every 10 minutes by itself |
| `dictation.start`, `dictation.stop` | No | `id` (the app's own uuid). Between them the app sends binary frames of 16 kHz mono 16-bit little-endian PCM (any even length). The app waits for the `dictation.start` ack before the first binary frame: the daemon drops audio that arrives earlier. One dictation per socket at a time. The `final` (or `error`) frame goes out before the `dictation.stop` ack. A recording stops itself at 2:00. The app falls back to Apple's on-device recognizer when the Mac is out of reach or the app is in demo mode |

## Attachments

1. The app prepares the file: a photo is resized to at most 2000 px on the long edge and sent as JPEG at about 0.8 quality; any other file goes as it is (at most 20 MB).
2. The app sends `attachment.upload` and the bytes. It may start as soon as the user picks the file. While the Mac is away the file waits on the iPhone and uploads before its `chat.send` is delivered.
3. The app sends `chat.send` with the ids. The daemon logs `user_message` with `attachments: [id, …]`. The log never holds file bytes.
4. For each attachment the lead's request builder reloads the upload by id and decides by content, not by what the app claimed (full rules in [../daemon/agent-loop.md](../daemon/agent-loop.md), "Attachments"): a UTF-8 text file of at most 100 KB is pasted into the message; an image reaches a model that takes images as an image block; every image and every other file is saved as `<workspace folder>/.oasis/attachments/<id>-<safe name>` and the message tells the lead that absolute path.
5. The chat shows the files under the user's bubble ([session-projection.md](session-projection.md)). Names and thumbnails are local to the iPhone that sent them; another device shows a plain file chip.

Push payloads (`aps.alert` title and one line, no code or diffs) carry `route` (`pr:<id>`, `task:<id>` or `workspace:<id>`) and, for an approval, `category: APPROVAL` with `task` and `call`: the Allow and Deny actions send `approval.allow` or `approval.deny` with those. The Mac sends a push only when `push_enabled`, a key is set up, and no app socket is open.

"Queues while away" follows [connection-and-cache.md](connection-and-cache.md), "What waits and what needs the Mac".

## Restart

On start the daemon closes any turn a crash left open, then resumes a lead session whose pause was answered but never resumed, whose turn was cut off mid-work, or that has an unanswered trigger. The app sees this as new events.

## Pairing

- First Mac: `oasis pair` shows a 6-digit code in the terminal. The user types it in the app. The app sends `{"type":"pair","code":"…","device":"…"}`. The daemon answers `{"type":"paired","token":"…","machine":{"id":"mac-mini","model":"Mac mini","version":"0.1.0"}}`, or `{"type":"error","code":"bad_code"}`. Then the app sends `hello` with the token.
- Each further Mac: the app lists daemons found on the tailnet. Both screens show a code, and the user taps "The codes match".
- Codes last 5 minutes and work once. Three wrong codes close the socket. Tokens are stored hashed in the daemon's database. `oasis pair --list` and `--revoke` manage them on the Mac.
- Revoking in the app removes the token, cache and that Mac's workspaces from the phone, and tells the daemon to drop the token if it can reach it.
- The daemon listens on localhost only. `tailscale serve` publishes it to the tailnet over HTTPS and WSS with the Mac's MagicDNS certificate, so iOS gets TLS without exceptions and nothing is reachable outside the tailnet.
