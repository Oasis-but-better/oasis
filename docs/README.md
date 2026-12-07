# Docs

| Doc | Covers |
|---|---|
| [protocol.md](protocol.md) | WebSocket frames, snapshot shape, state entities, read queries, commands, and Tailscale auth between the app and the daemon |
| [connection-and-cache.md](connection-and-cache.md) | Tailscale pairing, QR deep link (`oasis://connect`), Bonjour discovery, link states, offline cache |
| [spec-m5-cli-only.md](spec-m5-cli-only.md) | The CLI shape: commands, agent hosts, power policy, what was removed |

The earlier inbox, handover and terminal specs are in git history (tag `pre-cli-only`). When code and these docs disagree, fix both in the same change.
