# Docs

| Doc | Covers |
|---|---|
| [protocol.md](protocol.md) | WebSocket frames, snapshot shape, state entities, read queries, commands, and Tailscale auth between the app and the daemon |
| [connection-and-cache.md](connection-and-cache.md) | Tailscale pairing, QR deep link (`oasis://connect`), Bonjour discovery, link states, offline cache |
| [spec-workspace-env.md](spec-workspace-env.md) | Env files of cloned repos: seeding from `.env.example`, listing, editing from the app, the TUI and `oasis env`; values stay in the repo's `.env` (0600) |
| [spec-m5-cli-only.md](spec-m5-cli-only.md) | The CLI shape: commands, agent hosts, power policy, what was removed |

The earlier inbox, handover and terminal specs are in git history (tag `pre-cli-only`). When code and these docs disagree, fix both in the same change.
