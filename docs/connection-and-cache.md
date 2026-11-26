# Connection, cache, limits and input

How the iPhone reaches each Mac, what it shows when it cannot, how plan limits are read, and how dictation and attachments travel. The stub's code is in `ios/Sources/Link.swift` and `ios/Sources/Composer.swift`.

## Connection

- Every Mac and the iPhone sign in to the same Tailscale account; that is the only login. The app reaches each daemon at the Mac's MagicDNS name over the tailnet, and the daemon checks the caller's Tailscale identity (protocol.md, "Joining"). Nothing is exposed to the public internet.
- The daemon serves one WebSocket. On connect, the app sends the last event id it has for each session and the daemon replays what is newer.
- Push notifications are deferred: they need a paid Apple developer account for APNs.

## More than one machine

- **Finding the first Mac.** Each daemon announces itself over Bonjour as `_oasis._tcp` on the Mac's local networks (`dns-sd -R`, from `daemon/src/server/bonjour.ts`), once Tailscale knows the Mac's name. TXT: `v=1`, `id` (the snapshot's machine id), `host` (short MagicDNS name) and `dns` (full MagicDNS name). The service name is the Mac's name as Tailscale shows it. Nothing is served on the local network: the app lists these Macs on the Connect page and connects to `dns` over the tailnet. Bonjour does not cross the tailnet, so the list fills only when the iPhone and the Mac share a network; away from it, the user types the name (`MacBook Pro` or `macbook-pro`). The app asks for local-network access for this.
- Each machine runs its own daemon. The user picks or types one Mac once; every other Mac on the tailnet that runs Oasis joins from that Mac's `peers`. Profile → Devices lists them, and "Forget this Mac" drops one from the phone.
- A workspace lives on one machine. Its folder, worktrees and workers stay there. The sidebar groups workspaces by machine, with each machine's link state.
- Link state, cache and sync time are per machine. One machine away does not dim another machine's workspaces. The iPhone offline makes every machine `offline`.
- Plan limits belong to the provider account, not the machine. Every machine signed in to that account draws from the same windows, so the app shows them once.

## Link states

| State | When | The app shows |
|---|---|---|
| `live` | Socket open | Nothing extra |
| `reconnecting` | The socket dropped; retrying with backoff for up to 30 s | "Reconnecting" strip above the composer with the sync time |
| `unavailable` | The iPhone has a network but the Mac does not answer: asleep, off, or off the tailnet | "<Mac name> is not answering" strip, inbox alert, red dot in the sidebar and Home |
| `offline` | The iPhone has no network (`NWPathMonitor`) | "This iPhone is offline" strip, grey dot |

The app cannot ask Tailscale whether a peer is online, so `unavailable` means "the iPhone has a network and the connection attempts time out".

## What the cache keeps

The app keeps a snapshot on the iPhone so every screen opens without the Mac.

- **Always cached:** the workspace list, each workspace's chat projection (newest 300 items), tasks and their status, plans with every version, the inbox, PR summaries, and the plan limits.
- **Cached once opened:** PR diffs, evidence images and logs, and worker transcript steps.
- **Never cached:** raw vendor logs, evidence videos (they stream), and repo files.
- The cache is capped at 200 MB; opened items leave oldest first. Each screen shows "Synced 9:17 AM" while the link is down.

## What waits and what needs the Mac

- **Waits on the iPhone, sends on reconnect:** messages with their attachments, answers to ask cards, approvals and denials (`approval.*`, `task.approve`, `task.deny`), notes and steering messages to a worker, and change requests and line comments on PRs. A waiting message shows "Waiting for <Mac name>" under its bubble; a waiting note or change request says so in a toast. On reconnect they send oldest first.
- **Needs the Mac, dimmed while down:** merge, close PR, Start on a plan, retry, stop, interrupt, compact, creating, archiving or deleting a workspace, adding or removing a repo, and connecting or disconnecting a provider. These act on state that may have moved since the snapshot. A tap says why, for example "Merge needs <Mac name>, which is not answering". `needsMac(_:)` in `ios/Sources/Link.swift` applies the rule.
- **Works from the cache:** reading chats, tasks, plans, PRs and diffs already opened, editing a draft, and editing a plan before Start.

## Plan limits

Each worker plan shows its windows the way the CLI reports them: the share used, a meter, and when the window resets. Claude Code reports a 5-hour session and a week; Codex reports a 5-hour limit and a weekly limit. Both report percent used, so the app shows percent used. Antigravity reports share remaining per model group; the daemon converts it to share used.

The daemon reads the numbers on the Mac and stores them with the time it read them. Sources, checked on 2026-11-21:

- **Claude Code:** a `rate_limit_event` in the stream-json output carries the windows and reset times. It is in the CLI's code but not yet seen in a live run.
- **Codex:** its session logs under `~/.codex/sessions` record `rate_limits` snapshots: percent used, window length in minutes, and reset time, plus credits. The windows depend on the plan; a free plan showed one 30-day window. The `--json` stream does not carry them.
- **Antigravity:** `agy -p "/usage" --output-format json` reports two model groups ("Gemini Models", "Claude and GPT models"), each with a weekly and a 5-hour window: share remaining and reset time. It runs no model. The app shows share used (1 − remaining), one row per group and window. Today `Link.swift` leaves Antigravity out; that changes with the app work.

The agent itself bills the API, so its cost is tracked separately and does not use these windows.

## Dictation

- The iPhone records 16 kHz mono audio and streams it to the Mac. The daemon sends it to Groq Whisper `whisper-large-v3-turbo` through the round-robin key pool from `oasis-plugins/groq-voice`. The one `groq` credential may hold several keys separated by spaces, commas or newlines (3–5 keep dictation clear of the per-key rate limit); the pool rotates them and rests a key that hits its limit. Keys stay in the Oasis credential store on the Mac and never reach the phone.
- The prompt hint is the workspace's vocabulary: repo names, branch and file names from recent diffs, and task titles. That is how `EventChips.swift` comes back spelled right.
- While recording, a draft of the latest 10 s arrives about every 1.5 s, shown in italics. Stop sends the whole recording once for the final text. Recordings stop at 2 minutes.
- The transcript lands in the field for editing; dictation never sends.
- While the Mac is out of reach, dictation uses Apple's on-device recognizer and says "Listening on this iPhone".

## Attachments

- Camera, Photos and Files. An attachment starts uploading to the Mac when it is picked, so Send is quick; Send waits until uploads finish.
- While the Mac is out of reach, the file stays on the iPhone and uploads with the waiting message.
- On the Mac, the file is stored in the data dir, and the `user_message` event references it by id. What the lead sees, and the saved copy it can pass to a worker, are in [../daemon/agent-loop.md](../daemon/agent-loop.md), "Attachments".
- Photos are resized to 2000 px and sent as JPEG; other files go as they are. At most 10 per message, 20 MB each. The composer shows a chip per file with a thumbnail or name, a progress ring while it uploads, and a remove button.
- A message can be only attachments.
