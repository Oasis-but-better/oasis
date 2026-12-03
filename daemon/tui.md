# Terminal UI

Typing `oasis` opens the keyboard-driven Ink TUI for Mac setup, workspace management, and daemon settings. `↑`/`↓` navigate, `→`/`Enter` open or select, `←`/`Esc` go back, `/` filters lists where supported, `q` quits.

## Setup Wizard (`oasis setup`)

1. **Startup & core features:** Checks required startup tools (`node >= 25`, `git`), core feature tools (`gh`, `tailscale`), and optional `xcodebuild`, with built-in install and login actions (`brew install gh`, `gh auth login`, `brew install --cask tailscale`, `open -a Tailscale`).
2. **Agent CLIs & skills (optional):** Skippable step showing `claude-code`, `antigravity`, `codex`, and `agent-kit` skills (`~/.agents/skills`), with built-in install and sign-in actions for any you want to enable.
3. **Workspace Home:** Confirms `~/Workspaces` (or existing `~/Oasis`) and initializes `~/.oasis/{data,logs}`.
4. **Tailscale & autostart:** Checks Tailscale status, displays the scannable Unicode QR code (`oasis://connect?host=<MagicDNS>`) alongside power settings and LaunchAgent autostart (`oasis autostart on`).

## Home Menu

- **Workspaces:** Filter with `/`, create workspaces (clone GitHub repos, create new GitHub repos, or register local folders), inspect repo git status & branches (`Fetch`, `Pull`, `Switch branch`), rename workspaces, add/remove/attach repos (with Public/Private choice), configure and run repo test checks, archive, restore, or safely delete workspaces (with unpushed-work inspection).
  - **Workspace lane** (`Open workspace` in a workspace, component `WorkspaceLane`): sub-tabs switched with `←`/`→` or `Tab`/`Shift+Tab`. **Repos** (branch, changed count, ahead/behind, open PRs; `Enter` for Fetch, Pull, Switch branch; `r` refresh), **Git** (commit log with an ASCII graph, hash, subject, author, age, branch labels; `r` next repo, `m` older commits), **Files** (folder tree, `Enter` opens a folder or a read-only pager for a text file, `h`/`Backspace` up), **Terminal** (the folder path to `cd` into; no embedded terminal), **Agents** (placeholder until the daemon inbox lane). It reads `repo.overview`, `repo.graph`, `fs.list`, `fs.read` only.
- **Settings:** Inspect Readiness checks, view `Agent Quotas & CLIs` (usage windows, accounts, dev tools, and custom Claude/Codex config folders), configure Keep Awake, GitHub merge defaults (`squash` / `merge` / `rebase` + delete branch), display name, LaunchAgent autostart, Daemon status/restart/logs, iPhone terminal (on/off, approve or revoke each device), paired devices (with Tailscale QR view & 6-digit pairing codes), and trigger self-updates.
- **Pair device:** Jump directly to Tailscale QR & 6-digit pairing code management.
