# Docs

The contract between the daemon and the app. When code and these docs disagree, fix both in the same change.

| Doc | Covers |
|---|---|
| [protocol.md](protocol.md) | WebSocket frames, snapshot shape, state entities, read queries, commands, the agent inbox (threads, messages, attachments, agent commands), and Tailscale auth |
| [connection-and-cache.md](connection-and-cache.md) | Tailscale pairing, QR deep link (`oasis://connect`), Bonjour discovery, offline/cache behavior, CLI plan limits |
