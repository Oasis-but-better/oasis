# Terminal UI

Typing `oasis` opens the keyboard-driven Ink TUI for Mac setup, workspace management, and daemon settings. `Esc` goes back, arrows navigate, `/` filters lists where supported, `q` quits.

## Setup Wizard (`oasis setup`)

1. **Checks:** Checks `node`, `git`, `gh`, `xcodebuild`, `tailscale`, AI CLIs (`claude-code`, `antigravity`, `codex`), and `docker`.
2. **Workspace Home & skills:** Confirms `~/Workspaces` (or existing `~/Oasis`) and reports `@agents` skills (`~/.agents/skills`) status.
3. **Tailscale & autostart:** Checks Tailscale status, displays the scannable Unicode QR code (`oasis://connect?host=<MagicDNS>`) alongside power settings and LaunchAgent autostart (`oasis autostart on`).

## Home Menu

- **Workspaces:** Filter with `/`, create workspaces (clone GitHub repos, create new GitHub repos, or register local folders), rename workspaces, add/remove/attach repos (with Public/Private choice), configure and run repo test checks, archive, restore, or safely delete workspaces.
- **Settings:** Inspect Readiness checks, view `Agent Quotas & CLIs` (usage windows, accounts, dev tools, and custom Claude/Codex config folders), configure Keep Awake, GitHub merge defaults (`squash` / `merge` / `rebase` + delete branch), display name, LaunchAgent autostart, paired devices (with Tailscale QR view & 6-digit pairing codes), and trigger self-updates.
- **Pair device:** Jump directly to Tailscale QR & 6-digit pairing code management.
