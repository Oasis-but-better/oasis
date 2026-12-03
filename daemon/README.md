# Daemon

The Mac backend (`oasis`). It manages local project workspaces, clones/creates GitHub repos via `gh`, inspects git status and commit history, checks local dev tools and AI CLIs, and serves the iPhone app over Tailscale (`port 7878`).

## Install & Run

```sh
curl -fsSL https://raw.githubusercontent.com/Oasis-but-better/oasis/main/install.sh | bash
oasis
```

Available CLI commands (`daemon/src/cli/main.ts`):

- `oasis` / `oasis setup` — interactive Ink TUI setup & management portal (`Home`, `Workspaces`, `Settings`), printing the Tailscale QR code (`oasis://connect?host=...`)
- `oasis start | stop | restart | status` — daemon lifecycle
- `oasis autostart on | off` — per-user LaunchAgent management
- `oasis pair` (`--list`, `--revoke <device>`) — Tailscale QR link, paired devices
- `oasis terminal on | off | list | approve <device> | revoke <device>` — iPhone terminal on this Mac, off by default ([rules](../docs/protocol.md#terminal)); `on` and `approve` need an interactive terminal
- `oasis logs` (`--lines N`, `--follow`) — daemon logs
- `oasis update` — two-slot self-update from git/GitHub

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

## Verification

From the repo root:

```sh
./scripts/verify.sh --full
cd daemon && npm run build
```
