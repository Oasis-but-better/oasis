# Docs

The contract between the daemon and the app. When code and these docs disagree, fix one of them in the same change.

| Doc | Covers |
|---|---|
| [session-projection.md](session-projection.md) | Agent and worker session events, how each becomes a chat row, worker card or transcript step, and the worker approval flow |
| [connection-and-cache.md](connection-and-cache.md) | Tailscale, link states, more than one machine, what the app caches, what waits and what needs the Mac, plan limits, dictation, attachments |
| [protocol.md](protocol.md) | WebSocket frames, the snapshot, every command and whether it queues, pairing |
| [cadence-agent-session.jsonl](cadence-agent-session.jsonl) | Example agent session log: 71 events for the live Cadence run (14:02 to 14:35) |
| [recordings/](recordings/README.md) | Real lead and worker session logs from the first live run (Antigravity, Codex, Claude Code), for replaying in the app |
