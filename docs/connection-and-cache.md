# Connection & Cache

How the iPhone reaches each paired Mac, discovers Macs on and off local Wi-Fi, caches state locally, and what stays on the iPhone.

## Connection & Discovery

- **Tailscale identity is the login.** Every Mac and iPhone signed in to the same Tailscale account can connect directly at `ws://<MagicDNS>:7878`. A daemon on another port (`OASIS_PORT`) puts the port in its `oasis pair` link: `oasis://connect?host=<MagicDNS>%3A<port>`. Nothing is exposed to the public internet.
- **Workspace identity:** A workspace in the app is the pair (machine id, workspace id). Workspace ids are unique per Mac only.
- **Off-Wi-Fi discovery (QR & Deep Link):** `oasis pair` displays `oasis://connect?host=<full-MagicDNS>` alongside a scannable Unicode QR code. Scanning it in Oasis (Connect a Mac, Scan QR code) or with the iPhone Camera opens the link: the Camera launches the Oasis app via its `oasis://` URL scheme and connects immediately over Tailscale without typing hostnames. Two more links open content: `oasis://workspace?mac=<machine id>&id=<workspace id>[&repo=<repo>]` and `oasis://thread?mac=<machine id>&id=<thread id>` (an unpaired `mac` shows "That Mac is not paired"; a missing target shows "Not found on <Mac>").
- **On-Wi-Fi discovery (Bonjour):** Each daemon advertises `_oasis._tcp` locally (`dns-sd -R`) with `dns`, `host`, `id`, and `port` TXT records so same-Wi-Fi Macs appear automatically in the Connect screen. The app connects to `dns`, adding `:port` when it is not 7878, and the row shows the port too.
- **Multi-Mac pool:** Connecting to one Mac surfaces all other online Oasis Macs on the same tailnet via `snapshot.peers`, and per-Mac state (`workspaceRoot`, `githubLogin`, `readiness`, `workerClis`, `tools`) is stored independently per machine ID.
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

- **Always cached:** Workspace list, `github_login`, `workspace_root`, settings, CLI statuses, tool checks, readiness checks, and keep-awake state.
- **Cached when opened:** `repo_overview` and `github_repos` snapshots.
- **Queued while offline:** `workspace.update`, `workspace.archive`, `workspace.restore`, `settings.update`, `pr.merge`, `pr.close`, `device.revoke`.
- **Requires live Mac:** `workspace.create`, `workspace.delete`, `repo.add`, `repo.remove`, `repo.attach_github`, `fs.browse`, `fs.list`, `fs.read`, `repo.graph`, `repo.commit`, `refresh`, `workspace.status`.
