# Oasis iOS app

The Oasis iPhone app: the only interface to the daemons on your Macs. Live mode talks to a paired Mac over the link in `Sources/Live/`; demo mode (`-mode demo`) runs every flow on the scripted data in `Sources/Model.swift`.

Agents are off for now (`store.agentsOn`, from the snapshot's `machine.agents`; `false` in demo too). The app is a machine manager: Home shows the Mac's setup guide and the workspaces with their repos; a workspace shows its repo pane; settings show the Mac, the vendor CLIs with their accounts and usage, and GitHub. Chat, the inbox, tasks, plans and worker settings are hidden, not removed. See [../daemon/README.md](../daemon/README.md), "Agents off".

## Run

```sh
cd ~/Workspace/oasis-next/ios
xcodegen generate
open Oasis.xcodeproj   # pick an iPhone simulator, press Run
```

Needs Xcode 26+ (iOS 26 SDK) and `brew install xcodegen`.

## Enable the push entitlement

Push needs the Push Notifications capability, which a free Apple team cannot sign, so it is **off** by default. The simulator builds either way. With a paid developer account and the Mac's APNs key set up ([../daemon/push.md](../daemon/push.md)):

```sh
cd ~/Workspace/oasis-next/ios
OASIS_PUSH_ENTITLEMENTS=Push/Oasis.push.entitlements xcodegen generate   # adds aps-environment = development
```

Set your team in Xcode, build to the iPhone, then turn on Settings → Notifications. For TestFlight or the App Store change `aps-environment` in `Push/Oasis.push.entitlements` to `production` and pick production APNs on the Mac.

## Walkthrough

No tab bar. The sidebar (top-left button) switches between Home, Inbox, each workspace, Profile and Settings, so the bottom edge stays free for the composer.

1. Onboarding: welcome, how it works, Mac setup, pick your Mac, pairing code `481906`, tool checks (GitHub fails once to show the error), notifications.
2. Home: greeting, what needs you, workspaces, this week. The composer asks any workspace's lead.
3. Inbox: filter chips, inline Merge or Retry, swipe to clear or snooze.
4. Fulcrum: answer the lead's two questions, start the plan. Task 14 retries and opens a PR; task 15 gets stuck. Ask to change the 90 s rest after Start to see pushback.
5. Pebble: task 31 waits on an approval card for a command auto mode blocked.
6. PR review: tap a diff line to comment, pick a merge method, or close the PR from the header menu.
7. Workspace ⋯ menu: workspace settings (repos, check commands, agents, memory, delete) and archive. Archived workspaces are at the bottom of the sidebar.
8. Sidebar: workspaces grouped by machine; macbook-pro is away. Profile → Devices pairs or revokes a machine.
9. Settings → Simulate errors: link to mac-mini (live, retrying, Mac away, no network), signed out, near limit, merge conflict. Reset or replay onboarding there.

## Jump to a screen

```sh
xcrun simctl launch booted dev.oasis.app -start home        # or inbox, settings, profile, workspace:fulcrum, or an onboarding step: how, mac, connect, checks, notify, done
xcrun simctl launch booted dev.oasis.app -start workspace:btw -push task:7   # also pr:52, settings:lead, workspaceSettings:btw, decisions:cadence, files:pebble/pebble, file:pebble/pebble/README.md, graph:pebble/you/pebble, machine (the machine pane)
xcrun simctl launch booted dev.oasis.app -start home -sidebar 1
xcrun simctl launch booted dev.oasis.app -start home -hour 23   # preview the Home greeting for another hour
xcrun simctl launch booted dev.oasis.app -start workspace:cadence -demo 1 -demoSpeed 1.25   # play the scripted Cadence run (also: ⋯ menu > Play the run-through)
xcrun simctl launch booted dev.oasis.app -start workspace:cadence -link unavailable -linkBackAfter 30   # also reconnecting, offline; queued messages send when the link is back
```

## Design

- Type: Plus Jakarta Sans and DM Mono (converted from `apps/web/public/fonts`), Bitter for greetings and empty states only.
- Icons: Iconoir (`Sources/Icons.xcassets`, from the repo's `iconoir@7.12.2`), grey by default.
- Accent: marine in light mode, butter in dark mode. Tokens in `Sources/Theme.swift`.
- Floating glass header with no navigation bar, adapted from `apps/ios/Sources/FloatingHeader.swift`.

## Files

| File | Holds |
|---|---|
| `project.yml` | XcodeGen target (signing off) |
| `Sources/Theme.swift` | Colour tokens, fonts, `Icon` |
| `Sources/Components.swift` | Header, cards, rows, buttons, segmented control |
| `Sources/Model.swift` | Data types and the scripted `AppStore` |
| `Sources/App.swift` | App entry, sidebar shell, navigation, launch jumps |
| `Sources/Onboarding.swift` | First-run flow |
| `Sources/Home.swift` | Home, the any-agent composer with @ mentions, shared inbox rows |
| `Sources/Greeting.swift` | Rotating Home headline by hour band, weekday and state |
| `Sources/Inbox.swift` | Inbox |
| `Sources/ProfileSettings.swift` | Profile and every settings page (Agent: compaction points, summary model, idle compaction, limit fallback; Mac: accounts, config folders) |
| `Sources/MacReadiness.swift` | Mac page: Keep awake setting (mode, on battery), Readiness checks card, daemon `ws://` address row |
| `Sources/Decisions.swift` | Workspace → Decisions page: list, source quote, Retire and Restore |
| `Sources/Environment.swift` | Workspace → Environment page (variables, profiles, setup, check), value sheet, "Environment needed" chat card, secret-paste sheet, `env.*` commands. Never holds a value |
| `Sources/Workspace.swift` | Lead chat, tasks, pane switching (Chat, Tasks and Repos head the workspace menu; panes slide) |
| `Sources/Files.swift` | Files: the workspace folder from the Mac (`fs.list`), downloads in chunks (`fs.read`) to Caches, text view with line numbers, Quick Look for the rest, share sheet; demo tree |
| `Sources/CommitGraph.swift` | Commit graph: every branch as lanes (`repo.graph`, paged), refs as chips, one commit with its files and diffs (`repo.commit`); demo history |
| `Sources/Repos.swift` | Repos tab: live GitHub overview (status, PRs from every author, branches, commits), the See all list, the read-only page for a PR no Oasis task opened, demo stand-ins |
| `Sources/TaskReview.swift` | Task detail (per-run checkpoints: diff and revert), PR review |
| `Sources/RuntimeControls.swift` | Approval card for a live worker runtime (scopes, deny with a note), shown by capability flag. Steer and pause live in the task review bottom bar (`TaskReview.swift`) |
| `../docs/session-projection.md` | How agent and worker session events become chat rows, worker cards and transcripts, across vendors |
| `../docs/cadence-agent-session.jsonl` | Mock session log for the live Cadence run (14:02 to 14:35) |
| `Sources/Demo.swift` | Cadence history seed and the scripted live run: chat, plan, workers, PRs, plan-limit handoff to Codex |
| `Sources/NewWorkspace.swift` | New workspace sheet (multi-repo, new repo, providers) and the Oasis folder picker |
| `Sources/Evidence.swift` | PR evidence section and viewer |
| `Sources/Search.swift` | Search sheet |
| `Sources/Usage.swift` | Context ring and usage sheet |
| `Sources/Agents.swift` | Lead models and picker, context limit, usage card, error text, memory card and rows, API keys screen |
| `Sources/Link.swift` | Link states, the link strip, plan limits |
| `Sources/Plan.swift` | Plan card, plan sheet with versions and edits |
| `Sources/Fulcrum.swift` | Fulcrum's scripted ask, plan and pushback |
| `Sources/Approvals.swift` | Worker approval escalation and the approval card |
| `Sources/WorkspaceManagement.swift` | Workspace settings, archive and restore, safe delete, add or remove a repo |
| `Sources/Machines.swift` | Machines, per-machine link, pairing and revoke |
| `Sources/ChatText.swift` | Markdown rendering and chat date formats |
| `../docs/connection-and-cache.md` | Tailscale, link states, cache scope, plan limits, dictation, attachments |
| `Sources/Composer.swift` | Composer, dictation, add sheet |
| `Sources/Attachments.swift` | `Attachment`, upload state, local stash, photo resize and file prep, tile, camera and recent photos |
| `Sources/Connections.swift` | Connection rows and connection page |
| `Sources/Transcript.swift` | Worker session transcript |
| `Sources/Live/Wire.swift` | Tolerant `JSON` type, contract frames, commands, events, queueable set |
| `Sources/Live/Keychain.swift` | Per-machine token in the Keychain |
| `Sources/Live/DiskCache.swift` | Paired machines, entity and event cache, outbox file, 200 MB cap |
| `Sources/Live/DaemonConnection.swift` | WebSocket client: pair, hello with cursors, backoff, link states |
| `Sources/Live/Projection.swift` | Wire entities and session events into the app's model types |
| `Sources/Live/LiveSync.swift` | Connections, reducer, outbox, optimistic sends; writes into `AppStore` |
| `Sources/Live/LivePairing.swift` | Connect screen: Macs found nearby to pick, or a typed tailnet name; Demo or Live Mac switch |
| `Sources/Live/MacBrowser.swift` | Bonjour browser for `_oasis._tcp`: the Macs that run Oasis on this network, with their tailnet names |
| `Sources/Live/LiveActivities.swift` | Starts, updates and ends a Live Activity per active task from live sync (local, no push token) |
| `Shared/TaskActivity.swift` | `TaskActivityAttributes`, shared by the app and the widget extension |
| `Widget/TaskActivityWidget.swift` | `OasisWidgets` extension: the task Live Activity (Lock Screen, Dynamic Island) |

Modes: demo (scripted, default with no paired Mac) or live. Launch with `-mode demo|live`, or set `oasis.mode`. A paired Mac means live by default.
| `screenshots/` | Simulator captures of each screen |
