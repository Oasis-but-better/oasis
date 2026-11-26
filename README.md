# Oasis

A remote workspace and Mac manager. Each Mac runs the `oasis` daemon locally to clone GitHub repositories, manage local project folders, inspect git status and commit graphs, and verify developer tools and AI coding CLIs; the iPhone app connects directly over Tailscale.

| Folder | Holds | Entry |
|---|---|---|
| `ios/` | SwiftUI app for iPhone | [ios/README.md](ios/README.md) |
| `daemon/` | Node.js TypeScript daemon & Ink TUI (`oasis`) | [daemon/README.md](daemon/README.md) |
| `docs/` | Daemon–app WebSocket protocol and connection/cache contract | [docs/README.md](docs/README.md) |

## Install & quick start

```sh
curl -fsSL https://raw.githubusercontent.com/Oasis-but-better/oasis/main/install.sh | bash
oasis
```

1. `oasis` runs interactive setup on the Mac, checks `git`, `gh`, `xcodebuild`, `tailscale`, AI CLIs (`claude-code`, `antigravity`), and `@agents` skills (`~/.agents/skills`), and displays a scannable QR code (`oasis://connect?host=<MagicDNS>`).
2. Scan the QR code from iPhone Camera (or enter the Tailscale MagicDNS name in the Oasis app) to pair directly over your tailnet.
3. New workspaces default to `~/Workspaces` (or keep `~/Oasis` if already configured on that Mac).
