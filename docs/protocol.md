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
| `snapshot` | `machine` (`id`, `name`, `host?`, `model?`, `version`, `started_at?`, `tailnet?`, `workspace_root?`), `workspaces`, `plan_limits`, `settings`, `worker_clis?` (per provider: `installed`, `signed_in`, `version?`, `account?`, `plan?`, `email?`, `hint?`, `models?`, `current_model?`, `config_dir?`, `app?: { name, version? }`; `installed` means the CLI runs, `app` means the vendor's desktop app is on the Mac, so an app with no CLI is `installed: false` with `app` set), `tools?`, `readiness?`, `keep_awake?`, `machine_status?`, `github_login?`, `terminal?` (`TerminalStatus`), `peers: [{ name, host, dns }]` |
| `state` | `{ entity, id, value }` upsert or `value: null` delete for `workspace`, `plan_limit`, `worker_cli`, `tool`, `setting` (id `"global"`), `readiness` (id `"global"`), `keep_awake` (id `"global"`), `machine_status` (id `"global"`, every minute: power source, battery, CPU load, memory, disk, uptime), `github_login` (id `"global"`), `terminal` (id `"global"`, per connection), `repo_check` (id `<workspace>\|<repo>`), plus read replies (`repo_overview`, `repo_prs`, `gh_pr`, `github_repos`, `fs_dir`, `host_dir`, `fs_file`, `repo_graph`, `repo_commit`, `workspace_inspect`) |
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
| `workspace.update` | Yes | `{ workspace, name?, checks? }` (`checks`: map of `<repo>` to command string or `null`) |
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
| `device.revoke` | Yes | `{ device }` |
| `refresh` | No | `{ what?: ("limits" \| "worker_clis" \| "tools" \| "repos" \| "readiness" \| "machine")[] }` |

## Joining & Tailnet Trust

- **Listeners:** `127.0.0.1:7878` and the Mac's Tailscale IPv4 address (`port 7878`). Browsers (requests with `Origin`) are refused.
- **Identity:** Connections on the Tailscale IP are checked via `tailscale whois --json`; only nodes belonging to the Mac's own Tailscale account (`Self.UserID`) are accepted without a pairing code.
- **QR Deep Link:** `oasis setup` and `oasis pair` render a scannable QR code and URL `oasis://connect?host=<MagicDNS>` so the app's own scanner or the iPhone Camera opens Oasis and connects directly over the tailnet even when off local Wi-Fi.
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
