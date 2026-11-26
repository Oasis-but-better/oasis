# Terminal UI

Typing `oasis` opens the keyboard-driven Ink TUI for Mac setup, workspace management, and daemon settings. Esc goes back, arrows navigate, `/` filters lists where supported, `q` quits.

## Setup Wizard (`oasis setup`)

1. **Dependencies & CLIs:** Checks `git`, `gh`, `xcodebuild`, `tailscale`, AI CLIs (`claude-code`, `antigravity`), and `@agents` skills (`~/.agents/skills`).
2. **Workspace Home:** Confirms `~/Workspaces` (or existing `~/Oasis`).
3. **Daemon & Autostart:** Configures `caffeinate` keep-awake mode and per-user LaunchAgent autostart (`oasis autostart on`).
4. **Tailscale & Pair QR:** Checks Tailscale status and prints your Mac's MagicDNS name alongside a scannable Unicode QR code (`oasis://connect?host=<MagicDNS>`) to pair the iPhone app.

## Home Menu

- **Workspaces:** Create workspaces (clone GitHub repos, create new GitHub repos, or register local folders), inspect git status, rename, archive, restore, or safely delete workspaces.
- **Settings:** View Workspace Home, configure Keep Awake and GitHub merge defaults, manage LaunchAgent autostart, check paired devices, and trigger updates.
