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
- `oasis pair` (`--list`, `--revoke <device>`) — Tailscale QR + fallback 6-digit pairing codes
- `oasis logs` (`--lines N`, `--follow`) — daemon logs
- `oasis update` — two-slot self-update from git/GitHub

## Folders & Defaults

- **State & DB:** `~/.oasis` (override `OASIS_HOME`), holding SQLite (`state.db` via `node:sqlite`) and daemon logs.
- **Workspace Home:** Defaults to `~/Workspaces` on fresh installs; preserves `~/Oasis` on existing installs unless overridden with `OASIS_WORKSPACES`.

## Readiness & Tool Checks

At startup and on `refresh`, the daemon verifies:

- `git`, `gh` (and signed-in `github_login`), `xcodebuild` (plus simulator count), `tailscale`
- AI CLIs: `claude-code`, `antigravity`, and `codex` sign-in status + quota windows
- `@agents` skills (`~/.agents/skills/design-system/SKILL.md`, override `OASIS_SKILLS_DIR`)
- Mac power & launchd checks: `sleep 0`, `autorestart 1`, `caffeinate` keep-awake assertion, Tailscale daemon state, LaunchAgent autostart

## Verification

From the repo root:

```sh
./scripts/verify.sh --full
cd daemon && npm run build
```
