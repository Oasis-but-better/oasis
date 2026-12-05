# Daemon

The Mac backend (`oasis`). It manages local project workspaces, clones/creates GitHub repos via `gh`, inspects git status and commit history, checks local dev tools and AI CLIs, and serves the iPhone app over Tailscale (`port 7878`).

## Install & Run

```sh
brew install node gh && gh auth login   # the repo is private: gh signs git in
gh repo clone Oasis-but-better/oasis ~/.oasis/source && ~/.oasis/source/install.sh
oasis
oasis pair                              # QR code for the iPhone app
```

Available CLI commands (`daemon/src/cli/main.ts`):

- `oasis` / `oasis setup` — interactive Ink TUI setup & management portal (`Home`, `Workspaces`, `Settings`), printing the Tailscale QR code (`oasis://connect?host=...`)
- `oasis start | stop | restart | status` — daemon lifecycle
- `oasis autostart on | off` — per-user LaunchAgent management
- `oasis pair` (`--list`, `--revoke <device>`) — Tailscale QR link, paired devices
- `oasis terminal on | off | list | approve <device> | revoke <device>` — iPhone terminal on this Mac, off by default ([rules](../docs/protocol.md#terminal)); `on` and `approve` need an interactive terminal
- `oasis logs` (`--lines N`, `--follow`) — daemon logs
- `oasis update` — two-slot self-update from git/GitHub
- `oasis mcp-mail` — the MCP server (stdio) an agent talks to during a run. The daemon starts it; you never do ([Inbox and agents](#inbox-and-agents))

## Folders & Defaults

- **State & DB:** `~/.oasis` (override `OASIS_HOME`), holding SQLite (`state.db` via `node:sqlite`) and daemon logs.
- **Workspace Home:** Defaults to `~/Workspaces` on fresh installs; preserves `~/Oasis` on existing installs unless overridden with `OASIS_WORKSPACES`. At start, a managed workspace whose stored folder is gone is re-pointed to `<home>/<old folder name>` or `<home>/<id>` when that directory exists (repo paths are rebased; one log line per workspace).

## Readiness & Tool Checks

At startup and on `refresh`, the daemon verifies:

- `git`, `gh` (and signed-in `github_login`), `xcodebuild` (plus simulator count), `tailscale`
- Agent apps and CLIs: the Claude app, the ChatGPT app (Codex) and the Antigravity app, found in `/Applications` or `~/Applications` (name and version from `Info.plist`, never launched). Sign-in status and quota windows come from each CLI: the one on PATH, else the one the app ships (Claude's under `~/Library/Application Support/Claude/claude-code/`, Codex's inside ChatGPT.app). Antigravity ships none, so it still needs `agy`
- `@agents` skills (`~/.agents/skills/design-system/SKILL.md`, override `OASIS_SKILLS_DIR`)
- Mac power & launchd checks: `sleep 0`, `autorestart 1`, `caffeinate` keep-awake assertion, Tailscale daemon state, LaunchAgent autostart

## iPhone Terminal

`src/terminal/` runs shells through `node-pty` (exact version, prebuilt binaries). It loads on the first open: without the native module only the terminal fails, with a line in the daemon log. The loader makes `spawn-helper` executable, because the npm package ships it without that bit.

## Inbox and agents

The inbox is where the iPhone hands work to an agent. `src/inbox/` holds threads, messages, attachments and runs (SQLite migration 4) and the `inbox.*` commands. `src/agents/` runs the agents in print mode, one process per turn: Claude Code (`claude -p`, stream-json, resume by session id) and Antigravity (`agy -p`). There is no agent loop in Oasis.

- **Run lifecycle:** token and 0600 config in `<data>/runs/<run>/`, spawn in the workspace folder with stdin `/dev/null`, stream to `stream.ndjson`, wait for the agent's `reply` or `ask`, then exit (SIGTERM after 120 s or 30 s, SIGKILL 10 s later). While a run is active, tool steps update `thread.activity` at most once a second (cleared when the run ends). A run that ends without a tool call is synthesized from its final text; with no text it leaves a system note. A resume that never got a session id starts once fresh. Runs left running by a dead daemon become `interrupted` at the next start. At most 4 run at once (`OASIS_MAX_RUNS`), each at most 4 hours (`OASIS_RUN_MAX_MS`).
- **MCP:** `oasis mcp-mail` offers `reply`, `ask` and `search_mail`. Each call goes back to the daemon as an `agent.*` command with the run's token ([protocol](../docs/protocol.md#inbox)). Claude gets the server through `--mcp-config`; Antigravity through `agy mcp add` (once, name `oasis`, or `oasis-dev` for the dev daemon), with the run's config path in the environment.
- **Antigravity model:** each run passes `--model gemini-4-hydrogen-medium` (`AGY_DEFAULT_MODEL` in `src/agents/agy.ts`). `OASIS_AGY_MODEL` picks another id from `agy models`, such as `gemini-4-hydrogen-low`.
- **Fake agents:** `OASIS_FAKE_AGENTS=1` makes both agents a node script (`src/agents/fake.ts`) that calls the real MCP server. Put a tag in the ask: `[fake:question]`, `[fake:reply-images]`, `[fake:silent-exit]`, `[fake:exit2]`, `[fake:fail]`, `[fake:slow]`, `[fake:linger]`, `[fake:denial]`, `[fake:search]`.
- **Hand-over:** `inbox.reply` with `agent` switches the thread's agent (refused with `thread_busy` while queued or working), adds a system note and starts a fresh session with the labelled transcript; `@` in the TUI reply field picks the agent.
- **Migration 9:** adds `messages.agent` on agent messages (backfilled from `threads.agent`) so earlier replies keep their sender after a hand-over.
- **Spike findings** (agy pipe versus PTY, flags, fixtures): [../docs/spike-d0-findings.md](../docs/spike-d0-findings.md).

## Handover

`src/github/handoff.ts` moves a workspace's work to another Mac through GitHub (the commands are in [protocol](../docs/protocol.md#handover); the app orchestrates, daemons never talk to each other).

- **Save** (`handoff.save`): per repo, builds the working tree as a tree object in a temporary index (`GIT_INDEX_FILE` under `<data>/handoff/<uuid>`, removed in `finally`), commits it with `git commit-tree` (parent = `HEAD`) and pushes it to `origin` as `oasis/handoff/<workspace>-<UTC time>`. The real index, tree, `HEAD` and local branches are never touched, and the remote-tracking ref the push creates is deleted. Untracked files go in; files ignored by `.gitignore`, `.git/info/exclude` or `core.excludesFile` never do. A file over 50 MB stops the save. Refused while a run of the workspace is `queued` or `running`.
- **Receive** (`handoff.receive`): checks every repo first (dirty tree, fetch, commit match, target branch, other worktrees, and scoped ignored-file/folder clashes against both carrier and base trees with `core.ignorecase` and NFC normalization), then re-checks `runActive` before changing any repo. A dirty repo answers `{ received: false, dirty }`; with `save_local` it is saved first as a local branch `oasis/saved/<workspace>-<time>` plus a stash, never pushed, never `reset --hard` or `clean`. Then the work lands on the source's branch name at the source's `base`; a snapshot comes back as uncommitted changes (`git read-tree -u --reset <commit>`, then `git reset -q`). The carrier branch is deleted on origin last; a failed delete only sets `carrier_deleted: false`.
- **Status** (`workspace.status`): local `git status --porcelain=v2 --branch`, no fetch, no `gh`. Also emitted after a successful receive.
- Every git call is an argv array with `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never` and `GIT_OPTIONAL_LOCKS=0`; push and fetch time out after 300 s. Errors leave the daemon as `<code>: <redacted one-line detail>`.
- Threads carry `handoff_from` and `handoff_to` (migration 7; migration 8 strips backticks from old `Handed over from ` titles). The TUI thread view shows one line, "Handed over from <machine>" or "Handed over to <machine>". Starting a handover is not in the TUI.
- Tests: `src/github/handoff.test.ts` (temp repos and a local bare origin), `src/inbox/handoff.e2e.test.ts` (two daemons, one origin).

## Dev daemon

The branch daemon runs beside the installed one and never writes `~/.oasis`.

```sh
scripts/dev-daemon.sh seed          # copy the live DB read-only into ~/.oasis-dev, mint ~/.oasis-dev/dev-token
scripts/dev-daemon.sh run [--fake]  # 127.0.0.1:7879 only, no Bonjour, no tailnet; --fake = fake agents
scripts/dev-daemon.sh init          # like seed, with an empty DB (a second "Mac", see ../ios/README.md)
```

Env: `OASIS_DEV_HOME`, `OASIS_DEV_PORT`, `OASIS_DEV_SUFFIX` (machine host `<LocalHostName>-<suffix>`, default `dev`), `OASIS_DEV_WORKSPACES` (default `~/Workspaces`).

`OASIS_DEV=1` (set by the script) binds loopback only (it still reads the Tailscale owner and devices, read-only). `OASIS_USER_HOME=$HOME` keeps agent sign-in and quota probes on the real home. Never run `autostart`, `update` or `setup` with these variables. Real agents against it: `cd daemon && OASIS_E2E_REAL=1 npx vitest run src/agents/real.e2e.test.ts` (registers a throwaway `oasis-e2e` workspace in the dev DB, folder `~/Scratch/oasis-e2e`).

## Verification

From the repo root:

```sh
./scripts/verify.sh --full
cd daemon && npm run build
```
