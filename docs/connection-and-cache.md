# Connection, Cache & Limits

How the iPhone reaches each paired Mac, discovers Macs on and off local Wi-Fi, caches state locally, and reads CLI plan quotas.

## Connection & Discovery

- **Tailscale identity is the login.** Every Mac and iPhone signed in to the same Tailscale account can connect directly at `ws://<MagicDNS>:7878`. A daemon on another port (`OASIS_PORT`) puts the port in its `oasis pair` link: `oasis://connect?host=<MagicDNS>%3A<port>`. Nothing is exposed to the public internet.
- **Workspace identity:** A workspace in the app is the pair (machine id, workspace id). Workspace ids are unique per Mac only.
- **Off-Wi-Fi discovery (QR & Deep Link):** `oasis setup` and `oasis pair` display `oasis://connect?host=<full-MagicDNS>` alongside a scannable Unicode QR code. Scanning it in Oasis (Connect a Mac, Scan QR code) or with the iPhone Camera opens the link: the Camera launches the Oasis app via its `oasis://` URL scheme and connects immediately over Tailscale without typing hostnames. Two more links open content: `oasis://workspace?mac=<machine id>&id=<workspace id>[&repo=<repo>]` and `oasis://thread?mac=<machine id>&id=<thread id>` (an unpaired `mac` shows "That Mac is not paired"; a missing target shows "Not found on <Mac>").
- **On-Wi-Fi discovery (Bonjour):** Each daemon advertises `_oasis._tcp` locally (`dns-sd -R`) with `dns`, `host`, `id`, and `port` TXT records so same-Wi-Fi Macs appear automatically in the Connect screen. The app connects to `dns`, adding `:port` when it is not 7878, and the row shows the port too.
- **Multi-Mac pool:** Connecting to one Mac surfaces all other online Oasis Macs on the same tailnet via `snapshot.peers`, and per-Mac state (`workspaceRoot`, `githubLogin`, `readiness`, `workerClis`, `tools`, `planLimits`) is stored independently per machine ID.
- **Push notifications:** Disabled/removed for now so no paid Apple Developer entitlement is required.

## Link States

| State | Meaning | UI Behavior |
|---|---|---|
| `live` | WebSocket connected & synced | Online green status dot |
| `reconnecting` | Socket dropped; retrying with backoff | Yellow dot; non-queueable Mac actions dimmed |
| `unavailable` | Network is up, Mac unreachable (asleep / off Tailscale) | Red dot; shows last sync timestamp |
| `offline` | iPhone has no network (`NWPathMonitor`) | Grey dot |

## Local Cache

Stored per machine ID in Application Support (`DiskCache.swift`, 200 MB cap):

- **Always cached:** Workspace list, `github_login`, `workspace_root`, settings, CLI statuses, tool checks, readiness checks, keep-awake state, and plan limits.
- **Inbox threads:** the snapshot's `threads` (every thread that is not done, plus done ones from the last 7 days) are cached with the machine state, so the Inbox list and per-workspace unread counts show offline. `thread` frames update them; `inbox_threads` read pages merge into them.
- **Cached when opened:** `repo_overview` and `github_repos` snapshots, `workspace_status` (per Mac, so a linked workspace's chips show an offline Mac's last status), and `inbox_thread` (a thread's messages, as last opened).
- **Blobs:** attachment bytes from `blob.read` are stored whole under `blobs/<sha256>` in the cache folder. They are content-addressed, so a copy never goes stale. When the cap is hit they leave after opened items and before anything else.
- **Queued while offline:** `workspace.update`, `workspace.archive`, `workspace.restore`, `settings.update`, `pr.merge`, `pr.close`, `device.revoke`.
- **No offline queue for the Inbox:** `inbox.send`, `inbox.reply`, `inbox.done`, `inbox.reopen`, `inbox.forward`, `inbox.read` and the reads `inbox.threads`, `inbox.thread`, `inbox.session` and `blob.read` need a live Mac. Offline, the app shows cached threads and says the Mac is needed.
- **Handover needs live Macs:** `workspace.status`, `handoff.save`, `handoff.receive`, `inbox.handoff_note` and `inbox.handed_over` are never queued. A handover runs only while both Macs are live; the app says which Mac is not connected. See [Handover](protocol.md#handover).
- **Requires live Mac:** `workspace.create`, `workspace.delete`, `repo.add`, `repo.remove`, `repo.attach_github`, `fs.browse`, `fs.list`, `fs.read`, `repo.graph`, `repo.commit`, `refresh`, `terminal.*`.
- **Never cached or queued:** Terminal access, session IDs, input and output. They stay in memory, and the app drops the output when the screen closes or the app goes to the background. After a drop the app attaches again, with Face ID, and the Mac replays the recent output.

## CLI Plan Limits

- **Claude Code:** Parsed from `claude -p /usage` (`workerClis["claude-code"]` + 5h/weekly windows in `plan_limits`).
- **Antigravity:** Parsed from `agy -p /usage --output-format json` (quota windows converted to `used = 1 - remaining`). Antigravity reports no email, so its limits carry no `account`.
- **Codex:** Read from the newest local session log under `~/.codex/sessions` (the latest `token_count` `rate_limits` record, no model call). `read_at` is that record's own `timestamp`, so a log from last week shows as last week. The daemon labels it with the signed-in email only when the record is not older than `auth.json`; otherwise it stays unlabelled.
- **Account labels:** Claude Code and Codex limits carry `account` (the email from `worker_clis`) when known. When a CLI's signed-in account changes, readings labelled with the old account are dropped.
- **In the app:** limits show per provider account across all connected Macs. Key: provider + `account` (+ `group`) when the account is known, else provider + Mac, so unlabelled limits never merge across Macs. The newest reading per key wins, and the Macs that report it are listed. A Mac's own page shows only its own limits.
