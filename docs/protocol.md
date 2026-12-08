# Protocol

The messages between the app and a daemon. One WebSocket per Mac, at `ws://<MagicDNS name>:7878/` over Tailscale (or `ws://127.0.0.1:7878` on loopback), JSON text frames only.

## Connect

1. The app opens the WebSocket and sends `hello`:
   ```json
   {"type":"hello","token":"…","app_version":"0.1"}
   ```
   On a tailnet connection, `token` may be omitted because the daemon authenticates the caller via `tailscale whois --json`. On loopback, a paired device token is required.
2. Invalid or revoked credentials receive `{"type":"error","code":"unpaired"}` and close with `4401`.
3. Accepted connections immediately receive one `snapshot` frame with current state, followed by incremental `state` upserts/deletions as things change.

## Frames from the daemon

| Frame | Holds |
|---|---|
| `snapshot` | `machine` (`id`, `name`, `host?`, `model?` (the dev daemon adds ` (dev)`), `version`, `started_at?`, `tailnet?`, `workspace_root?`), `workspaces` (each repo may carry `env?: { files, set, total }`: env files found, keys with a value in `.env`, keys in the template or `.env`; computed by the daemon, never stored, refreshed every minute, after `env.set` and `env.status`; each workspace may carry `host_status?: { claude: { on, running, url?, error? }, agy: { on, running, instance? } }`: live state of its agent hosts, never stored; `claude.url` is the `https://claude.ai/code?environment=...` link the host printed in its log (sent only while the host runs), `claude.error` says why an on host is down, `agy.instance` is the name from `agy remote-control status`; the daemon polls every minute and on `refresh` of `machine`, and again a few seconds after a hosts change; it also rides on `workspace` state frames), `settings`, `worker_clis?` (per provider: `installed`, `signed_in`, `version?`, `account?`, `plan?`, `email?`, `hint?`, `models?`, `current_model?`, `config_dir?`, `app?: { name, version? }`; `installed` means the CLI runs, `app` means the vendor's desktop app is on the Mac, so an app with no CLI is `installed: false` with `app` set), `tools?`, `readiness?`, `keep_awake?`, `machine_status?`, `github_login?`, `github_accounts?: [{ login, active }]` (the Mac's `gh` accounts on github.com; left out when gh is missing), `peers: [{ name, host, dns }]`, `owner?: { login, name, avatar_url? }` (the Tailscale identity of this Mac's owner), `devices?: [{ id, name, os, online, last_seen?, self, oasis, connected }]` (the owner's tailnet nodes; `id` is the StableID; `oasis` runs Oasis; `connected` means a signed-in non-agent client on this daemon comes from that node; `owner` and `devices` are left out when Tailscale is missing or not running), `paired?: [{ device, created_at }]` (devices with a live token, agent run tokens left out, never a hash). The daemon sends a fresh `snapshot` to every signed-in client when a tailnet client connects or leaves, after `device.revoke`, and when the owner, devices or peers change |
| `state` | `{ entity, id, value }` upsert or `value: null` delete for `workspace`, `worker_cli`, `tool`, `setting` (id `"global"`), `readiness` (id `"global"`), `keep_awake` (id `"global"`), `machine_status` (id `"global"`, every minute: power source, battery, CPU load, memory, disk, uptime), `github_login` (id `"global"`), `github_accounts` (id `"global"`, `[{ login, active }]`, emitted when the list or the active account changes), `repo_check` (id `<workspace>\|<repo>`), plus read replies (`repo_overview`, `repo_prs`, `gh_pr`, `gh_asset`, `github_repos`, `fs_dir`, `host_dir`, `fs_file`, `repo_graph`, `repo_commit`, `workspace_inspect`, `workspace_status`, `repo_env`) |
| `ack` | `{ id, ok, error?, result? }` acknowledging a command. Command-specific results include `workspace.create` -> `{ workspace }` and `workspace.delete` -> `{ deleted, blocked? }` |
| `paired` | `{ token, machine: { id, model, version } }` in reply to `pair` |
| `error` | `{ code, message? }` |

## Commands from the app

Every command is `{"type":"command","id":"<uuid>","cmd":"…","args":{…}}`. Repeated `id`s return the stored result (idempotent); failures return `ack` with `ok: false`.

| Command | Queues while away | Args & Behavior |
|---|---|---|
| `workspace.create` | No | `{ name, source }` where `source` is `{ kind: "github", repos: string[] }`, `{ kind: "new", repo: string, private?: boolean }`, `{ kind: "folder", path: string }`, or `{ kind: "empty" }` (an empty managed folder; add repos with `repo.add`), with optional `hosts: { claude?, agy? }`, applied before the workspace is stored (a failure is a normal `ack` error and a managed folder just made is removed): claude on trusts the folder and installs its LaunchAgent, agy on trusts the folder and makes sure the one `agy remote-control` daemon runs. A repo the signed-in `gh` user does not own is forked (`gh repo fork --clone`, so `upstream` is set); an owned one is cloned. Clones/creates under `workspace_root` (`~/Workspaces` default, or preserves `~/Oasis`) or registers an existing folder in place |
| `workspace.update` | Yes | `{ workspace, name?, checks?, hosts? }` (`checks`: map of `<repo>` to command string or `null`; `hosts`: `{ claude?, agy? }`, whether that agent's remote-control host runs for this workspace; the change is applied first and a failure is an `ack` error that stores nothing: claude on installs the LaunchAgent, off removes it; agy on starts the daemon, off stops it when no active workspace still wants it. The Claude host runs in the repo folder with `--spawn worktree` when the workspace has exactly one repo, else in the workspace folder with `--spawn same-dir`; `repo.add`, `repo.attach_github` and `repo.remove` re-place it. `oasis hosts` uses this command) |
| `workspace.archive` | Yes | `{ workspace }`. Removes the workspace's Claude host and stops agy when nothing wants it; the `hosts` flags stay |
| `workspace.restore` | Yes | `{ workspace }`. Brings the workspace's hosts back |
| `workspace.delete` | No | `{ workspace, force?, keep_files? }`. With `keep_files` it only unregisters and never touches the folder or checks for local work (used by `oasis workspace remove`). The Claude host is removed and agy stopped when nothing wants it. Otherwise it inspects managed workspace repos for unpushed commits/uncommitted changes/stashes; returns `{ deleted: false, blocked: UnpushedWork[] }` unless `force: true`. A managed folder moves to the Trash (`~/.Trash`, a unique name when taken), not deleted. External `folder` workspaces remove only Oasis metadata and leave files on disk untouched |
| `workspace.status` | No (read) | `{ workspace }` -> `state` entity `workspace_status`, id `<workspace>`: `{ workspace, repos: [{ repo, branch?, detached, upstream?, ahead, behind, changed, untracked, head? }], read_at }`, local git only (no fetch, no `gh`) |
| `workspace.inspect` | No (read) | `{ workspace }` -> `state` entity `workspace_inspect`, id `<workspace>`: `{ workspace, folder, managed, unpushed: UnpushedWork[], read_at }` |
| `repo.add` | No | `{ workspace, repo, create?: boolean, private?: boolean }`. Clones an existing repo or creates a new GitHub repo inside the workspace folder. After a fresh clone (also in `workspace.create` with `kind: "github"`) each env template whose `.env` does not exist and is ignored by git is copied to that `.env` (mode `0600`); best effort, never fails the clone |
| `repo.attach_github` | No | `{ workspace, path?, repo, private?: boolean, create?: boolean }`. Initializes git if needed, creates/attaches remote, and pushes `main` for a local folder workspace |
| `repo.remove` | No | `{ workspace, repo }` -> `{ removed: true, checkout_deleted: boolean }` |
| `repo.fetch` | No | `{ workspace, repo }` -> `git fetch --prune` on the Mac checkout, emits updated `repo_overview` |
| `repo.pull` | No | `{ workspace, repo }` -> `git pull --ff-only` (requires clean tracked working tree), emits updated `repo_overview` |
| `repo.checkout` | No | `{ workspace, repo, branch }` -> switches checked-out branch (requires clean tracked tree), emits updated `repo_overview` |
| `repo.run_check` | No | `{ workspace, repo }` -> runs the repo's configured local test/check command inside the Mac checkout (saving GitHub Actions minutes), emits `state` entity `repo_check`, id `<workspace>\|<repo>` |
| `github.repos` | No (read) | `{ fresh? }` -> `state` entity `github_repos`, id `"global"`: `{ repos: [{ id, name, owner, private, description?, default_branch, updated_at, pushed_at?, role }], read_at }` (owner, collaborator, and org repos via `gh`) |
| `repo.overview` | No (read) | `{ workspace, repo, fresh? }` -> `state` entity `repo_overview`, id `<workspace>\|<repo>`: git status, open PRs, counts, branches, recent commits, `default_behind`, `github_error?`, `url?` |
| `repo.prs` | No (read) | `{ workspace, repo, state, cursor?, fresh? }` -> `state` entity `repo_prs`, id `<workspace>\|<repo>\|<state>\|<cursor or 0>` |
| `pr.view` | No (read) | `{ workspace, repo, number, fresh? }` -> `state` entity `gh_pr`, id `<workspace>\|<repo>\|<number>`; `body` is the PR description as Markdown (the app renders it, images included) |
| `gh.asset` | No (read) | `{ url }` -> `state` entity `gh_asset`, id `<url>`: `{ url, mime, size, data }` (base64 image, at most 10 MB; PNG, JPEG, GIF, WebP, HEIC or AVIF, never SVG). https on `github.com` or `*.githubusercontent.com` only. `github.com/<o>/<r>/blob\|raw/<ref>/<path>` and `raw.githubusercontent.com/<o>/<r>/<ref>/<path>` read `gh api repos/<o>/<r>/contents/<path>?ref=<ref>` with the raw media type (a ref with slashes is tried split by split); other URLs (`github.com/user-attachments/assets/...`, `private-user-images.githubusercontent.com`) are fetched with the Mac's `gh auth token`, following redirects only within those hosts. The token never leaves the daemon |
| `pr.merge` | No | `{ workspace, repo, number, method?, delete_branch? }` -> merges open GitHub PR, optionally cleans up local/remote branch, emits updated `repo_overview` & `gh_pr` |
| `pr.close` | No | `{ workspace, repo, number, delete_branch? }` -> closes open GitHub PR, emits updated `repo_overview` & `gh_pr` |
| `fs.browse` | No (read) | `{ path? }` (defaults to `$HOME`) -> `state` entity `host_dir`, id `path ?? ""`: `{ path, parent?, entries: [{ name, path, is_repo, repo_slug?, has_remote? }], read_at }` for picking existing Mac folders |
| `fs.list` | No (read) | `{ workspace, path, hidden? }` -> `state` entity `fs_dir`, id `<workspace>\|<path>` |
| `fs.read` | No (read) | `{ workspace, path, offset? }` -> chunked base64 `state` entity `fs_file` (`1 MiB` per chunk). A file named `.env` is refused: error `env_file: Open it in Environment` (read it with `env.reveal`; `fs.list` still lists it) |
| `env.status` | No (read) | `{ workspace, repo }` -> `state` entity `repo_env`, id `<workspace>\|<repo>`, to the requester: `{ workspace, repo, files: [{ path, template?, exists, ignored, tracked, keys: [{ key, set, in_template, in_env }] }], read_at }`. Files: the repo root and folders to depth 2 (not `node_modules`, `venv`, dot folders or symlinks) with a `.env.example`, `.env.sample` or `.env.template` (first found) or a `.env`; at most 20. Key names and flags only, never a value |
| `env.reveal` | No (own path) | `{ workspace, repo, path }` -> ack `result: { path, values: { KEY: value } }`, to the requester only. `path` is a `.env` file from `env.status`. Never stored, never in a `state` frame, never in the command-result cache; a repeated id runs again |
| `env.set` | No (own path) | `{ workspace, repo, path, values: { KEY: string \| null }, exclude? }` -> ack `result: { file }` (an `EnvFile`, no values). A string sets the key, `null` removes it; comments, order and `export` stay; new keys go at the end; the file is written atomically with mode `0600`. Keys match `[A-Za-z_][A-Za-z0-9_]*`; a value is at most 64 KiB with no NUL; at most 200 keys. Then `repo_env` and `workspace` state frames go to every signed-in client (no values). Errors: `path not allowed: <path>` (traversal, `.git`, symlink escape, a name other than `.env`), `env_tracked: <path> is tracked by git`, `env_not_ignored: <path> is not ignored by git` (retry with `exclude: true` to add `/<path>` to this clone's `.git/info/exclude`; Oasis never edits `.gitignore` and never runs `git add` or `git commit`) |
| `repo.graph` | No (read) | `{ workspace, repo, cursor?, fresh? }` -> `state` entity `repo_graph`, id `<workspace>\|<repo>\|<cursor or 0>` |
| `repo.commit` | No (read) | `{ workspace, repo, sha }` -> `state` entity `repo_commit`, id `<workspace>\|<repo>\|<sha>` |
| `settings.update` | Yes | `{ user_name?, merge_method?, keep_awake? ("off" \| "always" \| "timed"; old "while_working" reads as "always"), keep_awake_minutes? (with "timed", 1 to 1440), keep_awake_on_battery?, delete_branch?, worker_homes? }` |
| `machine.display_off` | No | `{}` -> turns the display off; the Mac stays awake |
| `github.switch` | No | `{ login }` (a GitHub username) -> `gh auth switch --hostname github.com --user <login>`, then refreshes `github_login` and `github_accounts` |
| `device.revoke` | Yes | `{ device, token? }`. Without `token` the caller unpairs itself. `token` (a hash prefix of at least 4, as `oasis pair --list` shows) revokes that device instead and closes its connections; the TUI's Pairing screen uses it |
| `refresh` | No | `{ what?: ("worker_clis" \| "tools" \| "repos" \| "readiness" \| "machine")[] }` |

## Joining & Tailnet Trust

- **Listeners:** `127.0.0.1:7878` and the Mac's Tailscale IPv4 address (`port 7878`). Browsers (requests with `Origin`) are refused.
- **Identity:** Connections on the Tailscale IP are checked via `tailscale whois --json`; only nodes belonging to the Mac's own Tailscale account (`Self.UserID`) are accepted without a pairing code.
- **Workspace identity:** A workspace in the app is the pair (machine id, workspace id). Workspace ids are unique per Mac only.
- **QR Deep Link:** `oasis pair` renders a scannable QR code and URL `oasis://connect?host=<MagicDNS>` so the app's own scanner or the iPhone Camera opens Oasis and connects directly over the tailnet even when off local Wi-Fi.
- **Workspace links:** `oasis://workspace?mac=<machine id>&id=<workspace id>[&repo=<repo>]` opens the Workspace tab on that workspace. An unpaired `mac` shows "That Mac is not paired"; a missing workspace shows "Not found".
- **Multi-Mac Discovery:** `snapshot.peers` lists other online macOS nodes on the same tailnet responding on port 7878; the app connects to them automatically.
