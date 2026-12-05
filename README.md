# Oasis

A workspace manager for macOS with a local terminal UI (`oasis`) and an iPhone app for remote control over Tailscale. Everything stays on your Mac — no cloud server or relay.

## Use cases

- **Workspace management:** Group repositories into workspaces (`~/Workspaces` by default) by cloning from GitHub, creating new repos, or registering existing Mac folders.
- **Remote git & PR control:** Inspect branches, commit graphs, file trees, and GitHub PRs from your iPhone or terminal; fetch, pull, switch branches, run local test checks, and merge or close PRs on your Mac.
- **Mac readiness & AI quotas:** Keep your Mac awake and managed via `launchd`, verify developer tools (`git`, `gh`, `xcodebuild`, `Tailscale`), and track sign-in status and usage quotas for `Claude Code`, `Antigravity`, and `Codex`.

## Tech stack

- **Mac daemon & TUI (`daemon/`):** Node.js (`>= 25`), TypeScript, SQLite (`node:sqlite`), WebSockets (`ws`), Ink (`React` terminal UI), `launchd`, Bonjour (`dns-sd`), and Tailscale (`whois` + MagicDNS).
- **iOS app (`ios/`):** SwiftUI (iOS 26+), `@Observable`, `Network` (`NWBrowser`, `NWPathMonitor`), `URLSessionWebSocketTask`, Keychain, local disk cache, and XcodeGen (`project.yml`).
- **Contract (`docs/`):** Typed JSON WebSocket snapshot/state/command protocol.

## Layout

| Folder | Holds | Entry |
|---|---|---|
| `ios/` | SwiftUI app for iPhone | [ios/README.md](ios/README.md) |
| `daemon/` | Node.js daemon & Ink TUI (`oasis`) | [daemon/README.md](daemon/README.md) |
| `docs/` | Daemon–app WebSocket protocol and cache contract | [docs/README.md](docs/README.md) |

## Install & setup

```sh
brew install node gh && gh auth login   # the repo is private: gh signs git in
gh repo clone Oasis-but-better/oasis ~/.oasis/source && ~/.oasis/source/install.sh
oasis
oasis pair                              # QR code for the iPhone app
```

1. **Startup requirements:** `Node >= 25` and `git`.
2. **Core features:** `GitHub CLI (gh)` and `Tailscale` (installable and configurable directly inside the `oasis` setup wizard; `Xcode` is optional for iOS builds).
3. **Optional tools:** `Claude Code`, `Antigravity`, `Codex`, and `skills` (`~/skills`, installed to `~/.agents/skills`) can be installed, signed in, or skipped during setup.
4. **Pair iPhone:** Scan the QR code (`oasis://connect?host=<MagicDNS>`) printed at setup, pick your Mac nearby, or enter its Tailscale name in the iOS app.

## Author

Built by Hiten Kataria ([Oasis-but-better](https://github.com/Oasis-but-better)).
