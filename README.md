# Oasis

A personal meta harness. A daemon on the Mac Mini drives agent CLIs (Claude Code, Codex, Antigravity) in git worktrees. The iPhone app is the only interface.

| Folder | Holds | Entry |
|---|---|---|
| `ios/` | SwiftUI app. Today a scripted stub with no backend: every flow runs on mock data | [ios/README.md](ios/README.md) |
| `daemon/` | The backend that runs on each Mac. Not built yet | [daemon/README.md](daemon/README.md) |
| `docs/` | The spec both sides follow: session events, connection, cache | [docs/README.md](docs/README.md) |

## How the pieces fit

1. You message a workspace's agent from the iPhone.
2. The daemon runs the agent loop on a model API. The agent plans, asks you questions, and starts workers.
3. Each worker is a vendor CLI in its own worktree. The daemon maps its output to one worker event schema.
4. Every event goes to the session log on the Mac. The app streams the log over Tailscale and keeps a cached snapshot.
5. You review PRs, answer asks and approvals, and merge from the iPhone.

The old harness (`Oasis-but-better/oasis-deprecated` on GitHub; no longer cloned on this Mac) is reference only. Nothing here imports it.
