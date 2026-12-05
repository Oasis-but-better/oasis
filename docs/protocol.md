# Protocol

The messages between the app and a daemon. One WebSocket per Mac, at `ws://<MagicDNS name>:7878/` over Tailscale (or `ws://127.0.0.1:7878` on loopback), JSON text frames only.

## Connect

1. The app opens the WebSocket and sends `hello`:
   ```json
   {"type":"hello","token":"…","app_version":"0.1"}
   ```
   On a tailnet connection, `token` may be omitted because the daemon authenticates the caller via `tailscale whois --json`. On loopback, a token (`~/.oasis/tui-token` for the local TUI or a paired device token) is required.
2. Invalid or revoked credentials receive `{"type":"error","code":"unpaired"}` and close with `4401`.
3. Accepted connections immediately receive one `snapshot` frame with current state, followed by incremental `state` upserts/deletions as things change.

## Frames from the daemon

| Frame | Holds |
|---|---|
| `snapshot` | `machine` (`id`, `name`, `host?`, `model?`, `version`, `started_at?`, `tailnet?`, `workspace_root?`), `workspaces`, `plan_limits`, `settings`, `worker_clis?` (per provider: `installed`, `signed_in`, `version?`, `account?`, `plan?`, `email?`, `hint?`, `models?`, `current_model?`, `config_dir?`, `app?: { name, version? }`; `installed` means the CLI runs, `app` means the vendor's desktop app is on the Mac, so an app with no CLI is `installed: false` with `app` set), `tools?`, `readiness?`, `keep_awake?`, `machine_status?`, `github_login?`, `github_accounts?: [{ login, active }]` (the Mac's `gh` accounts on github.com; left out when gh is missing), `terminal?` (`TerminalStatus`), `threads?` (see [Inbox](#inbox)), `peers: [{ name, host, dns }]`, `owner?: { login, name, avatar_url? }` (the Tailscale identity of this Mac's owner), `devices?: [{ id, name, os, online, last_seen?, self, oasis, connected }]` (the owner's tailnet nodes; `id` is the StableID; `oasis` runs Oasis; `connected` means a signed-in non-agent client on this daemon comes from that node; `owner` and `devices` are left out when Tailscale is missing or not running), `paired?: [{ device, created_at }]` (devices with a live token, agent run tokens left out, never a hash). The daemon sends a fresh `snapshot` to every signed-in client when a tailnet client connects or leaves, after `device.revoke`, and when the owner, devices or peers change |
| `state` | `{ entity, id, value }` upsert or `value: null` delete for `workspace`, `plan_limit`, `worker_cli`, `tool`, `setting` (id `"global"`), `readiness` (id `"global"`), `keep_awake` (id `"global"`), `machine_status` (id `"global"`, every minute: power source, battery, CPU load, memory, disk, uptime), `github_login` (id `"global"`), `github_accounts` (id `"global"`, `[{ login, active }]`, emitted when the list or the active account changes), `terminal` (id `"global"`, per connection), `repo_check` (id `<workspace>\|<repo>`), `thread` and `message` (see [Inbox](#inbox)), plus read replies (`repo_overview`, `repo_prs`, `gh_pr`, `github_repos`, `fs_dir`, `host_dir`, `fs_file`, `repo_graph`, `repo_commit`, `workspace_inspect`, `workspace_status`, `inbox_threads`, `inbox_thread`, `inbox_session`, `inbox_search`, `blob`) |
| `ack` | `{ id, ok, error?, result? }` acknowledging a command. Command-specific results include `workspace.create` -> `{ workspace }` and `workspace.delete` -> `{ deleted, blocked? }` |
| `paired` | `{ token, machine: { id, model, version } }` in reply to `pair` |
| `terminal.*` | See [Terminal](#terminal) |
| `error` | `{ code, message? }` |

A `plan_limit` is `{ provider, group?, plan?, account?, windows: [{ window, used, resets_at }], read_at }`, keyed `<provider>:<group>`. `account` is the signed-in email from `worker_clis` and is set only for Claude Code and Codex, only when known. Antigravity never has one. A reading labelled with a previous account is deleted when the CLI's account changes. `read_at` is when the numbers were read; for Codex it is the session-log record's own `timestamp`, so old data shows as old.

## Commands from the app

Every command is `{"type":"command","id":"<uuid>","cmd":"…","args":{…}}`. Repeated `id`s return the stored result (idempotent); failures return `ack` with `ok: false`.

| Command | Queues while away | Args & Behavior |
|---|---|---|
| `workspace.create` | No | `{ name, source }` where `source` is `{ kind: "github", repos: string[] }`, `{ kind: "new", repo: string, private?: boolean }`, or `{ kind: "folder", path: string }`. Clones/creates under `workspace_root` (`~/Workspaces` default, or preserves `~/Oasis`) or registers an existing folder in place |
| `workspace.update` | Yes | `{ workspace, name?, checks?, agents?, preapproved? }` (`checks`: map of `<repo>` to command string or `null`; `agents` and `preapproved` as in [Inbox](#inbox)) |
| `workspace.archive` | Yes | `{ workspace }` |
| `workspace.restore` | Yes | `{ workspace }` |
| `workspace.delete` | No | `{ workspace, force? }`. Inspects managed workspace repos for unpushed commits/uncommitted changes/stashes; returns `{ deleted: false, blocked: UnpushedWork[] }` unless `force: true`. External `folder` workspaces remove only Oasis metadata and leave files on disk untouched |
| `workspace.inspect` | No (read) | `{ workspace }` -> `state` entity `workspace_inspect`, id `<workspace>`: `{ workspace, folder, managed, unpushed: UnpushedWork[], read_at }` |
| `workspace.open_app` | No | `{ workspace, provider: "claude-code" \| "codex" \| "antigravity" }` -> opens that provider's desktop app on the Mac for the workspace's stored folder (never a client path) with `/usr/bin/open` and an argv array, no shell. Answers `{ opened: true, app, with_folder }`. Claude: `claude://code/new?folder=<percent-encoded folder>` in Claude.app. Codex: `codex://threads/new?path=<percent-encoded folder>` in ChatGPT.app (or Codex.app). Antigravity: the app opens with no folder (`with_folder: false`; its bundle takes no folder). Apps are looked up in `/Applications` and `~/Applications`. Fails with `The <app> is not installed on this Mac`, an unknown workspace, or a missing folder |
| `repo.add` | No | `{ workspace, repo, create?: boolean, private?: boolean }`. Clones an existing repo or creates a new GitHub repo inside the workspace folder |
| `repo.attach_github` | No | `{ workspace, path?, repo, private?: boolean, create?: boolean }`. Initializes git if needed, creates/attaches remote, and pushes `main` for a local folder workspace |
| `repo.remove` | No | `{ workspace, repo }` -> `{ removed: true, checkout_deleted: boolean }` |
| `repo.fetch` | No | `{ workspace, repo }` -> `git fetch --prune` on the Mac checkout, emits updated `repo_overview` |
| `repo.pull` | No | `{ workspace, repo }` -> `git pull --ff-only` (requires clean tracked working tree), emits updated `repo_overview` |
| `repo.checkout` | No | `{ workspace, repo, branch }` -> switches checked-out branch (requires clean tracked tree), emits updated `repo_overview` |
| `repo.run_check` | No | `{ workspace, repo }` -> runs the repo's configured local test/check command inside the Mac checkout (saving GitHub Actions minutes), emits `state` entity `repo_check`, id `<workspace>\|<repo>` |
| `github.repos` | No (read) | `{ fresh? }` -> `state` entity `github_repos`, id `"global"`: `{ repos: [{ id, name, owner, private, description?, default_branch, updated_at, role }], read_at }` (owner, collaborator, and org repos via `gh`) |
| `repo.overview` | No (read) | `{ workspace, repo, fresh? }` -> `state` entity `repo_overview`, id `<workspace>\|<repo>`: git status, open PRs, counts, branches, recent commits, `default_behind`, `github_error?`, `url?` |
| `repo.prs` | No (read) | `{ workspace, repo, state, cursor?, fresh? }` -> `state` entity `repo_prs`, id `<workspace>\|<repo>\|<state>\|<cursor or 0>` |
| `pr.view` | No (read) | `{ workspace, repo, number, fresh? }` -> `state` entity `gh_pr`, id `<workspace>\|<repo>\|<number>` |
| `pr.merge` | No | `{ workspace, repo, number, method?, delete_branch? }` -> merges open GitHub PR, optionally cleans up local/remote branch, emits updated `repo_overview` & `gh_pr` |
| `pr.close` | No | `{ workspace, repo, number, delete_branch? }` -> closes open GitHub PR, emits updated `repo_overview` & `gh_pr` |
| `fs.browse` | No (read) | `{ path? }` (defaults to `$HOME`) -> `state` entity `host_dir`, id `path ?? ""`: `{ path, parent?, entries: [{ name, path, is_repo, repo_slug?, has_remote? }], read_at }` for picking existing Mac folders |
| `fs.list` | No (read) | `{ workspace, path, hidden? }` -> `state` entity `fs_dir`, id `<workspace>\|<path>` |
| `fs.read` | No (read) | `{ workspace, path, offset? }` -> chunked base64 `state` entity `fs_file` (`1 MiB` per chunk) |
| `repo.graph` | No (read) | `{ workspace, repo, cursor?, fresh? }` -> `state` entity `repo_graph`, id `<workspace>\|<repo>\|<cursor or 0>` |
| `repo.commit` | No (read) | `{ workspace, repo, sha }` -> `state` entity `repo_commit`, id `<workspace>\|<repo>\|<sha>` |
| `settings.update` | Yes | `{ user_name?, merge_method?, keep_awake? ("off" \| "always" \| "timed"; old "while_working" reads as "always"), keep_awake_minutes? (with "timed", 1 to 1440), keep_awake_on_battery?, delete_branch?, worker_homes? }` |
| `machine.display_off` | No | `{}` -> turns the display off; the Mac stays awake |
| `github.switch` | No | `{ login }` (a GitHub username) -> `gh auth switch --hostname github.com --user <login>`, then refreshes `github_login` and `github_accounts` |
| `device.revoke` | Yes | `{ device }` |
| `refresh` | No | `{ what?: ("limits" \| "worker_clis" \| "tools" \| "repos" \| "readiness" \| "machine")[] }` |

## Inbox

The owner tags an agent in a workspace (`@Claude`, `@Antigravity`) and sends an ask. The agent works on the Mac in a hidden session and answers once, with Markdown and evidence images. If it needs the owner, it asks a question; the owner's answer resumes the same vendor session. Every `inbox.*` command needs a live Mac ("Queues while away": No).

**Entities**

| Entity | Id | Value |
|---|---|---|
| `thread` | thread id | `{ id, workspace, agent, title, status, done, unread, last: { sender, kind, preview, at }, activity?: { text, at }, worked_ms?, pr_url?, forwarded_from?, handoff_from?: { machine, thread }, handoff_to?: { machine, thread }, created_at, updated_at }`. `handoff_from` and `handoff_to` are set by a [handover](#handover): the machine id and the thread id on the other Mac |
| `message` | message id | `{ id, thread, seq, sender, agent?, kind, body, pr_url?, worked_ms?, synthesized, attachments: [{ id, sha256, name, mime, bytes, width?, height? }], created_at, read_at? }` |
| `inbox_threads` (read) | `<workspace or empty>\|<filter>\|<cursor or 0>` | `{ workspace?, filter, threads: Thread[], next_cursor? }`, 50 per page, newest first |
| `inbox_thread` (read) | thread id | `{ thread: Thread, messages: Message[] }` |
| `inbox_session` (read) | thread id | `{ thread, agent, vendor_session?, folder, resume_command?, runs: [{ id, state, outcome?, exit_code?, denials, started_at?, ended_at?, log_path }] }` |
| `inbox_search` (read) | `<workspace or empty>\|<query>\|<limit>` | `{ query, hits: [{ thread, workspace, title, message, sender, snippet, at }] }`, newest first |
| `blob` (read) | `<sha256>\|<offset>` | `{ sha256, mime, bytes, offset, data (base64, 512 KiB raw at most), eof }` |

- `agent` is `claude-code` or `antigravity`. `status` is `queued`, `working` ("<Agent> is working"), `replied`, `question`, `failed` or `stopped`. `done` is separate from `status`. `sender` is `owner`, `agent` or `system`; `kind` is `ask`, `reply`, `question` or `note`. `activity` is set from tool steps while a run is queued or working (at most once a second, with `at` set to when it was updated) and cleared when the run ends; Oasis MCP and bookkeeping tools (`update_steps`, `manage_task`, `TodoWrite`) set no activity, and paths are shown relative to the workspace folder (else with `~` for the home folder).
- `preview` is plain text, Markdown stripped, at most 140 characters. It takes the lead of the last message and leaves out tables, code blocks and image lines. Paragraphs, headings and list items are joined with " · " (a space after a sentence or a colon). `title` is the first line of the first message, at most 200 characters. Both are cut at a sentence end or a word, never with an ellipsis. `unread` counts agent and system messages with no `read_at`.
- `worked_ms` on an agent message is the sum of run durations since the last owner message. On a thread it is the latest agent message's.
- `synthesized: true` marks a reply the daemon made from the agent's final text because the agent ended without calling `reply` or `ask`.
- Reply bodies are Markdown. `![alt](oasis-blob:<sha256>)` is an attached image; the app loads it with `blob.read`. Attachments not referenced in the body are shown as a gallery after it. PR links are stored as sent, unchecked; the repo comes from the PR URL.
- Filters: `all` is every thread that is not done; `unread` is any thread with an unread agent or system message; `done` is the done threads.
- `snapshot.threads?` holds every thread that is not done, plus done threads updated in the last 7 days, at most 1000, newest first. The app derives unread counts per workspace from it. `workspaces[]` values may carry `agents?: { "claude-code"?: { enabled }, "antigravity"?: { enabled } }` (missing means enabled when that CLI is installed) and `preapproved?: { checks, push_pr }` (missing means both `true`; in M1 these are instructions in the agent's brief, not enforcement).

**Commands from the app**

| Command | Queues while away | Args & Behavior |
|---|---|---|
| `inbox.send` | No | `{ workspace, agent, text, handoff_from?: { machine, thread }, attachments?: [{ sha256, name? }] }` -> `{ thread }`. Fails with `agent_not_enabled` when the agent is off for the workspace, or `unknown_blob` when an attachment is missing. Starts a run; attachments are copied to the run's `attachments` folder and passed to the agent. `handoff_from` is stored on the new thread |
| `inbox.reply` | No | `{ thread, text, fresh?, agent?, attachments?: [{ sha256, name? }] }` -> `{ thread }`. Adds an owner message and clears `done`. When `agent` differs from the thread's agent, hands the thread over: checks `agent_not_enabled`, refuses while `queued` or `working` with `thread_busy`, switches the thread's agent, adds a system note "Handed over to <Agent>", and starts the next run in a fresh session with the labelled transcript. Otherwise resumes the thread's vendor session, or starts fresh with the thread as the brief when `fresh` is set or there is no session. While a run is active, the message waits and starts the next turn when the run ends |
| `inbox.done` | No | `{ thread }`. Sets `done` and stops an active run (SIGTERM, then SIGKILL) |
| `inbox.reopen` | No | `{ thread }`. Clears `done`. Starts nothing |
| `inbox.forward` | No | `{ thread, agent, note? }` -> `{ thread }`. A new thread in the same workspace for another enabled agent, `forwarded_from` set, a fresh session with the old thread as the brief |
| `inbox.read` | No | `{ thread }`. Marks all its messages read |
| `inbox.threads` | No (read) | `{ workspace?, filter: "all" \| "unread" \| "done", cursor? }` -> `inbox_threads`. Without `workspace`: threads of every workspace on this Mac |
| `inbox.thread` | No (read) | `{ thread }` -> `inbox_thread` |
| `inbox.session` | No (read) | `{ thread }` -> `inbox_session`. `resume_command` is a line the owner can paste on the Mac to continue the session by hand |
| `inbox.search` | No (read) | `{ workspace?, query, limit? }` -> `inbox_search`. Case-insensitive match over message bodies and thread titles; all workspaces when `workspace` is omitted. `query` 1 to 500 characters, `limit` 1 to 50 (default 20) |
| `blob.read` | No (read) | `{ sha256, offset? }` -> `blob`. Only blobs an attachment references |
| `blob.put` | No | `{ name, data }` -> `{ blob }`. Uploads base64 file bytes (at most 10 MiB raw) into the blob store so `inbox.send` and `inbox.reply` can attach them |

**Agent commands.** Only a connection logged in with a run token may send `agent.*`, and such a connection may send nothing else. The daemon mints the token per run (device name `agent:<run>`) and revokes it when the run ends. Agent connections get no `snapshot` and no `state` frames. An agent command acts on its own run's thread only. The agent reaches these through the MCP server `oasis mcp-mail` (tools `reply`, `ask`, `search_mail`), never directly.

| Command | Args & Behavior |
|---|---|
| `agent.reply` | `{ markdown, attachments?: string[], pr_url? }`. Writes the agent's reply, status `replied`. A second `reply` or `ask` in the same run fails with `already_replied` |
| `agent.ask` | `{ markdown, attachments?: string[] }`. Writes a question, status `question` |
| `agent.search` | `{ query, limit? }` -> `{ hits }`. `LIKE` search over message bodies and thread titles of the same workspace |

**Attachments.** Each path is resolved with `realpath` and must sit inside the workspace folder or the run's out dir (`OASIS_OUT_DIR`, `<data>/runs/<run>/out`). At most 10 files of 20 MB each. The daemon copies each file into a content-addressed store (`<data>/inbox-blobs/<ab>/<sha256>`) and records its mime type and, for PNG, JPEG and GIF, its size. `![alt](<attached path>)` in the body becomes `![alt](oasis-blob:<sha256>)`.

**Errors** (the `error` of a failed `ack`): `agent_not_enabled`, `thread_busy`, `unknown_thread`, `unknown_blob`, `attachment_outside_workspace`, `attachment_too_large`, `already_replied`. A run-token connection that sends anything but `agent.*` gets the frame `{"type":"error","code":"forbidden"}` and is closed; so is a `pair` whose `device` starts with `agent:`. More than 4 runs at once on one Mac (`OASIS_MAX_RUNS`) queue as `queued`; that is not an error.

**Run outcomes** (in `inbox_session`): `replied`, `asked`, `synthesized`, `failed`, `stopped`, `resume_failed`, `limit_hit`, `interrupted`. A run that ends without calling `reply` or `ask` becomes a synthesized reply from its final text (exit code 2 with text becomes a question); with no text it becomes a system note and status `failed`. No thread stays `working` after its process ends. A resume whose session is gone gets one fresh retry with a note. Runs left running by a dead daemon become `interrupted` at the next start; an agent process still alive from such a run is killed. At shutdown, running and queued runs become `interrupted` with a note, status `failed`.

## Handover

The owner moves a workspace's work from one Mac to another through GitHub. The source Mac saves everything to a carrier branch on origin without touching its own tree, index or branch. The target fetches it and puts the work on the source's branch name. The app orchestrates the steps; daemons never talk to each other. Every command here needs a live Mac ("Queues while away": No).

**Entities**

| Entity | Id | Value |
|---|---|---|
| `workspace_status` (read) | `<workspace>` | `{ workspace, repos: [{ repo, branch?, detached, upstream?, ahead, behind, changed, untracked, head? }], read_at }`. Local git only: no fetch, no `gh`. `changed` counts staged, unstaged and conflicted paths. `untracked` counts untracked paths that are not ignored. `head` is absent on an unborn branch. A `handoff.receive` that succeeded also emits it |

**Commands from the app**

| Command | Queues while away | Args & Behavior |
|---|---|---|
| `workspace.status` | No (read) | `{ workspace }` -> `workspace_status` |
| `handoff.save` | No | `{ workspace, repos?: string[] }` -> `{ handoff: { workspace, branch, created_at, repos: [{ repo, commit, base?, source_branch?, kind: "snapshot" \| "head" }], skipped: [{ repo, reason: "clean" \| "not_github" }] } }`. Saves each repo that has changes, or commits on no remote branch, into one commit and pushes it to `origin` as `branch`. Never changes the working tree, the index, `HEAD` or any local branch. `kind: "head"` means the tree had no changes and the current commit was pushed as it is. `source_branch` is absent for a detached `HEAD`, `base` for an unborn one. A repo whose id starts with `local/` is skipped as `not_github` |
| `handoff.receive` | No | `{ workspace, branch, repos: [{ repo, commit, base?, source_branch?, kind }], save_local?: boolean }` -> `{ received: true, carrier_deleted: boolean, repos: [{ repo, branch, commit, saved_branch?, stash? }] }` or `{ received: false, dirty: [{ repo, branch?, changed, untracked }] }`. `repos` are the target's repo ids (the app maps them by GitHub slug). Refuses with `handoff_run_active` while a run of the workspace is active. Checks every repo (dirty tree, fetch, commit, target branch, a target branch checked out in another worktree, an ignored file or folder on the target that clashes with the handover or base tree) before it changes any. A dirty repo without `save_local` gives `received: false` and changes nothing. With `save_local` it first saves each dirty repo as the local branch `oasis/saved/<workspace>-<time>` (never pushed) and stashes with untracked files. Then it puts the work on the source's branch name `source_branch` (for a detached source, a local `oasis/handoff/<workspace>-<time>`), pointing at `base`, so real commits arrive as commits. For `kind: "snapshot"` the working tree then equals the snapshot and the index equals `HEAD`: changes show as uncommitted, new files as untracked, deletions as deleted, as on the source. At the end it deletes the carrier branch on origin and its remote-tracking ref; a failed delete gives `carrier_deleted: false` and is not an error. A failed receive leaves the carrier on origin for a retry. Cancelling the app flow after `handoff.save` returns stops before `handoff.receive` and leaves the carrier branch on origin; cancelling while `handoff.receive` is in flight stops the app flow from starting the new thread, while the daemon's receive runs to completion (finishing checkout and deleting the carrier, or failing with no rollback and keeping the carrier). In the result, `branch` is the branch now checked out, `commit` is the carrier commit received, `saved_branch` and `stash` (the stash commit) are set only after `save_local` |
| `inbox.handoff_note` | No | `{ thread, to }` -> `{ thread }`. Adds an owner message with the daemon's fixed text and resumes the thread's session, as `inbox.reply` does. Text: "Write a handoff note for <to>. The work moves to that Mac on a git branch. Do not change files. Reply with three short sections: Done, Open, Next steps." `to` is the target Mac's name, at most 80 characters |
| `inbox.handed_over` | No | `{ thread, to: { machine, thread } }` -> `{ thread }`. Stores `handoff_to` on the source thread and marks it done. `inbox.reopen` still works |

**Branch names** are `oasis/handoff/<workspace>-<YYYYMMDD>-<HHMMSS>Z` for the carrier and `oasis/saved/<workspace>-<YYYYMMDD>-<HHMMSS>Z` for a target's saved work, in UTC. On a name clash the daemon adds `-2`, once. `handoff.save` uses one carrier name for all repos: a clash on a repo after another repo went out under the first name fails with `handoff_push_rejected`.

**What is saved.** Tracked changes (staged and unstaged), deletions, and untracked files that are not ignored. Never a file ignored by `.gitignore`, `.git/info/exclude` or `core.excludesFile`. A file over 50 MB stops the save. Staged content that differs from the working tree is not kept apart: the working tree version is saved. Submodules go over as gitlinks only. Push hooks run (no `--no-verify`), so Git LFS works; push and fetch time out after 300 s.

**Errors** (the `error` of a failed `ack` starts with the code; a `: detail` may follow, redacted, one line): `unknown_workspace`, `handoff_nothing` (every repo is clean), `handoff_run_active` (a run of this workspace is `queued` or `running`), `handoff_no_origin`, `handoff_auth_failed`, `handoff_push_rejected`, `handoff_push_failed`, `handoff_file_too_large` (an added file is over 50 MB; the detail lists paths), `handoff_unknown_repo`, `handoff_fetch_failed`, `handoff_commit_mismatch` (the carrier branch is not at the saved commit), `handoff_branch_exists` (the target's branch is at another commit and neither contains the other), `handoff_checkout_failed` (also: the target branch is checked out in another worktree, or the carrier holds files the target ignores; the detail names them). A receive that fails after it changed a repo rolls nothing back and keeps the carrier: the detail lists the repos received (`received: <repo> on <branch>`) and the saves made (`saved: <repo> as <branch> stash <sha>`). A save that fails after some repos were pushed rolls nothing back: the detail lists them, and a later successful receive deletes them.

## Joining & Tailnet Trust

- **Listeners:** `127.0.0.1:7878` and the Mac's Tailscale IPv4 address (`port 7878`). Browsers (requests with `Origin`) are refused.
- **Identity:** Connections on the Tailscale IP are checked via `tailscale whois --json`; only nodes belonging to the Mac's own Tailscale account (`Self.UserID`) are accepted without a pairing code.
- **Workspace identity:** A workspace in the app is the pair (machine id, workspace id). Workspace ids are unique per Mac only.
- **QR Deep Link:** `oasis setup` and `oasis pair` render a scannable QR code and URL `oasis://connect?host=<MagicDNS>` so the app's own scanner or the iPhone Camera opens Oasis and connects directly over the tailnet even when off local Wi-Fi.
- **Workspace and thread links:** `oasis://workspace?mac=<machine id>&id=<workspace id>[&repo=<repo>]` opens the Workspace tab on that workspace. `oasis://thread?mac=<machine id>&id=<thread id>` opens the thread. An unpaired `mac` shows "That Mac is not paired"; a missing workspace or thread shows "Not found on <Mac>".
- **Multi-Mac Discovery:** `snapshot.peers` lists other online macOS nodes on the same tailnet responding on port 7878; the app connects to them automatically.
- **Terminal pairing:** The TUI pairs itself over loopback with a single-use code it writes to the store (`{"type":"pair","code":"…","device":"…"}`). No code is shown to the user; the app does not use this frame.

## Terminal

A shell on the Mac for an approved iPhone. Off by default. It runs any command as the Mac's user, so the rules below are strict.

| Frame from the app | Holds |
|---|---|
| `terminal.open` | `{ id, workspace, cols, rows }`. Starts the user's login shell in the workspace's stored folder (never a path from the app) |
| `terminal.attach` | `{ id, terminal, cols, rows }`. Takes over a session this node opened before |
| `terminal.input` | `{ terminal, data }`, base64, at most 64 KB decoded |
| `terminal.resize` | `{ terminal, cols, rows }`, 2 to 500 columns, 1 to 300 rows |
| `terminal.detach` | `{ terminal }`. Stops output to this connection; the shell keeps running |
| `terminal.close` | `{ terminal }`. Ends the shell |

| Frame from the daemon | Holds |
|---|---|
| `terminal.opened` | `{ id, terminal, workspace, reattached, replay? }`. `replay` is the recent output (base64, at most 256 KB), sent on attach |
| `terminal.denied` | `{ id, reason, message }`. `reason`: `off`, `pending`, `revoked`, `not_tailnet`, `unknown_workspace`, `limit`, `not_found`, `unavailable` |
| `terminal.output` | `{ terminal, seq, data }`, base64 bytes in order; `seq` counts up from 1 within one attachment |
| `terminal.exit` | `{ terminal, reason, code? }`. `reason`: `exited`, `closed`, `revoked`, `off`, `detached`, `shutdown` |

`TerminalStatus` is `{ enabled, access, sessions: [{ terminal, workspace, started_at }] }`. `access` is `unavailable`, `none`, `pending`, `approved` or `revoked` for this connection's node, and `sessions` lists only that node's sessions. It is read only.

**Who may open one**

- **Switch:** Only the Mac turns the terminal on, with `oasis terminal on` or the TUI (Settings, iPhone terminal). Both write the local store. No frame or command can turn it on, `settings.update` included.
- **Approval:** A device is its Tailscale `StableID` from `tailscale whois`, not its name. The first `terminal.open` from an unknown node records a request. Only the Mac approves it, with `oasis terminal approve <device>` or the TUI. The default is to deny.
- **Not over loopback or with a token:** Such a connection has no verified node. It always gets `not_tailnet`.
- **Taking it away:** `oasis terminal off` and `oasis terminal revoke <device>` end live sessions within about a second. Every input frame is checked too.
- **Session IDs:** 32 random bytes, bound to the node that opened them. Another node gets `not_found`.
- **Face ID:** The app asks for Face ID or the device passcode before each open and attach. This gate is on the phone only. The daemon cannot check it, so a modified app on an approved phone could skip it.

**Limits**

- 4 sessions per Mac.
- 256 KB of output per session in memory, for replay. Nothing goes to disk.
- A slow connection pauses the shell's output (256 KB queued, resumes at 64 KB).
- A detached session ends after 30 minutes. A connection that misses a 30-second ping is detached. All sessions end when the daemon stops.
- The daemon log records start, attach, end, deny, request, on, off, approve and revoke with node, workspace and time. It never records input or output.

**Known limit:** `repo.run_check` runs a command the app can set with `workspace.update`. Any device on the owner's Tailscale account, and any paired token, can thus run a command without this switch. The terminal rules do not close that older path.
