# Oasis iOS app

The one Oasis iPhone app: Inbox, Workspace and Settings. Bundle `dev.oasis.app`, display name "Oasis", URL scheme `oasis`. It replaced the earlier `ios/` app and the side-by-side "Oasis Next" build (`dev.oasis.next`).

## Run

```sh
cd ios
xcodegen generate
open Oasis.xcodeproj   # pick an iPhone simulator, press Run
```

Or build from the CLI:

```sh
cd ios && xcodegen generate
xcodebuild -project Oasis.xcodeproj -scheme Oasis -destination 'generic/platform=iOS Simulator' -derivedDataPath build build -quiet
```

Tests: `xcodebuild test -project Oasis.xcodeproj -scheme Oasis -destination 'platform=iOS Simulator,name=<iPhone>' -quiet` runs `OasisTests`. `scripts/verify.sh --full` does the same.

Against the dev daemon (`scripts/dev-daemon.sh run`, port 7879): `xcrun simctl launch <sim> dev.oasis.app -connectHost 127.0.0.1:7879 -connectToken "$(cat ~/.oasis-dev/dev-token)"`.

Two Macs on one machine: start a second daemon with its own home and port, then pass comma lists of equal length (connected in order):

```sh
OASIS_DEV_HOME=~/.oasis-dev2 OASIS_DEV_SUFFIX=dev2 scripts/dev-daemon.sh init
OASIS_DEV_HOME=~/.oasis-dev2 OASIS_DEV_PORT=7880 OASIS_DEV_WORKSPACES=~/Scratch/oasis/mac2-ws scripts/dev-daemon.sh run --fake
xcrun simctl launch <sim> dev.oasis.app -connectHost "127.0.0.1:7879,127.0.0.1:7880" -connectToken "$(cat ~/.oasis-dev/dev-token),$(cat ~/.oasis-dev2/dev-token)"
```

DEBUG fixtures: launch with `-inboxFixtures 1` and the app runs on typed threads from the prototype, with no daemon (`Sources/InboxFixtures.swift`, PNGs and an HTML chart in `DebugResources/Fixtures`, copied into Debug builds only). `-fixtureMacs 2` adds a second Mac whose `pebble` workspace shares its id with the first. With two Macs, `-handoverFixture slow|dirty|fail|noteFail` runs the hand-over on local data (slow steps, a dirty target, a failed check out, no note), and `-fixtureOffline 1` takes the second Mac offline. Live dev daemons: `-connectHost "127.0.0.1:7879,127.0.0.1:7880" -connectToken "<token1>,<token2>"` pairs with one or more Macs at launch. Start screens: `-start lane:inbox|workspace|settings` (Inbox is the default), `tab:<anything>` (opens the Workspace tab), `workspace:<mac>/<id>`, `thread:<mac>/<thread>`, `inbox:<mac>/<id>` (Inbox with the compose chip on that workspace), `repo:<mac>/<id>|<owner/repo>`, `workspaceSettings:<mac>/<id>`, `files:<mac>/<id>`, `commitGraph:<mac>/<id>|<repo>`, `repoPRs:<mac>/<id>|<repo>|<state>`. A bare `<id>` still works: it resolves to the first active workspace with that id, in paired-Mac order. Links: `oasis://workspace?mac=<machine id>&id=<id>[&repo=]`, `oasis://thread?mac=<machine id>&id=<thread id>`.

Needs Xcode 26+ (iOS 26 SDK) and `brew install xcodegen`.

## Design

- **Fonts:** Plus Jakarta Sans, DM Mono, and Bitter (display serif for greetings and empty states).
- **Palette:** Warm paper light mode (`#F9F5E8` canvas, `#1565C0` marine accent) and neutral-cool charcoal dark mode (`#161614` canvas, `#FFF09E` butter accent). Pastel red destructive actions (`#BC5246` / `#E89A8F`).
- **Navigation:** Floating Liquid Glass header circles and a native bottom tab bar for Inbox, Workspace and Settings, one navigation stack per tab; the selected tab fades in (no sidebar). Supports Dynamic Type `.xSmall ... .accessibility2`.
- **Deep Link:** Registers the `oasis://` URL scheme (`oasis://connect?host=<MagicDNS>`) so scanning (in the app's Connect screen, or with the Camera) the QR code printed by `oasis setup` or `oasis pair` launches Oasis and pairs directly over Tailscale.

## Files

| File | Holds |
|---|---|
| `project.yml` | XcodeGen spec (`Oasis` app + `oasis://` URL scheme + Tailscale ATS exceptions) |
| `Sources/Theme.swift` | Light and cool dark color tokens, fonts, Iconoir `Icon` |
| `Sources/Components.swift` | Floating glass header, cards, rows, buttons, sheets, segmented controls |
| `Sources/Model.swift` | Observable `AppStore`, per-machine state maps, workspace/repo models, deep link handler |
| `Sources/App.swift` | App entry, `Nav` (lane, workspace, pushed routes), navigation stack, toast banner |
| `Sources/Lanes.swift` | Inbox, Workspace and Settings tabs; header with workspace pill (offline dot); switcher sheet grouped by Mac with New workspace and Archived |
| `Sources/WorkspaceLane.swift` | Workspace lane: repo chips (All, then each repo); All adds Browse files and Open terminal |
| `Sources/Agents.swift` | Taggable agents (avatar, role, per-workspace flags) and the Agents section |
| `Sources/Inbox.swift` | Thread and message models, `InboxHub`, `inbox.*` commands, the Inbox list |
| `Sources/InboxThread.swift` | Thread view as an email thread (subject, then sender line and Markdown body per entry; live `activity` on the working line; sender lines per message agent; composer hands the thread to another agent by `@`), session details with run durations, forward picker |
| `Sources/Composer.swift` | New-job bar with the `@` agent picker; reply bar |
| `Sources/MarkdownView.swift` | Markdown blocks as views, image resolver, PR link chip |
| `Sources/ImageViewer.swift` | Full-screen viewer: one carousel over a thread's images and HTML pages, with zoom, paging and swipe-down close |
| `Sources/HTMLPage.swift` | Agent-attached standalone HTML pages (charts) in a locked-down web view: no network, no navigation; inline card and viewer page |
| `Sources/InboxFixtures.swift` | DEBUG-only fixtures for `-inboxFixtures 1` |
| `Sources/LinkMath.swift` | Linked workspaces: the same GitHub repos on several Macs, and the chip text per Mac |
| `Sources/Handover.swift` | `HandoverFlow` (note, save and push, check out, new thread), its command layer and pure helpers |
| `Sources/HandoverSheet.swift` | The hand-over sheet: note source, agent, steps and the dirty-target prompt |
| `Sources/Live/Blobs.swift` | `blob.read` in chunks, disk cache by sha256 |
| `Tests/` | `OasisTests`: Markdown parser, inbox projection, tab navigation, linked workspaces, hand-over flow |
| `Sources/Onboarding.swift` | Multi-step Mac setup & Tailscale connect flow |
| `Sources/Home.swift` | `MacSetupCard`: one card per Mac with open setup checks, at the top of Settings |
| `Sources/Greeting.swift` | Dynamic time/weekday greeting copy |
| `Sources/Haptics.swift` | Haptic taps and alerts, off when Settings turns Haptics off |
| `Sources/ProfileSettings.swift` | Settings tab (Tailscale profile, Machines, quotas, inline GitHub, signed-in devices, appearance, haptics, About, sign-out) and the per-Mac page |
| `Sources/MacReadiness.swift` | Power panel (battery, keep awake, display off), Mac status, Mac Setup readiness checks, Daemon address row |
| `Sources/Link.swift` | Link state banner, quota meters per provider account across Macs (`PlanLimitsCard`, `UsageSheet`; `AppStore.usageGroups`), `needsMac` modifier |
| `Sources/Machines.swift` | Link state, Mac detail line, `macsNeedingAttention` (Settings badge), revoke/forget |
| `Sources/NewWorkspace.swift` | Multi-select GitHub repo picker (`github.repos`), New Repo builder, live Mac `HostFolderPicker` (`fs.browse`), and live creation progress |
| `Sources/Workspace.swift` | Workspace root view (`RepoView` + `AttachGitHubSheet` for linking local folders to GitHub) |
| `Sources/WorkspaceManagement.swift` | Workspace settings (rename, folder path, check commands, `AddRepoSheet`, archive, safe `DeleteWorkspaceSheet` with `workspace.inspect`) |
| `Sources/Repos.swift` | `RepoHub`, live repo overview, `repo.fetch`/`pull`/`checkout`, local Mac test runner (`repo.run_check`), PR list, & PR merge/close |
| `Sources/Files.swift` | `FileHub`, live workspace file browser (`fs.list`) and chunked file download (`fs.read`), `FilePreviewView` (text panes, else Quick Look), quiet file icons |
| `Sources/FilePreviewViews.swift` | Preview and Source panes: Markdown blocks, JSON tree, sandboxed HTML (`WKWebView`, scripts and network off), coloured source with find |
| `Sources/FilePreviewMarkdown.swift` | Pure Markdown block parser and inline styling (Foundation only) |
| `Sources/FilePreviewJSON.swift` | Pure ordered JSON parser (key order and number text kept, depth limit) and lazy tree rows (Foundation only) |
| `Sources/FilePreviewSyntax.swift` | Pure line-by-line syntax tokenizer with state across lines (Foundation only) |
| `Sources/FilePreviewText.swift` | Pure helpers: file kind by extension, CRLF-safe line split, find (Foundation only) |
| `Sources/Terminal.swift` | `TerminalHub` (in memory only), Face ID gate, SwiftTerm view, key bar and the Terminal screen of a workspace |
| `Sources/CommitGraph.swift` | `GraphHub`, topological lane commit graph (`repo.graph`) & commit diff viewer (`repo.commit`) |
| `Sources/Search.swift` | Search across active workspaces and repos |
| `Sources/Live/` | WebSocket client (`DaemonConnection`), wire framing (`Wire`), entity mappers (`Projection`), disk cache (`DiskCache`), `Keychain`, Bonjour (`MacBrowser`), pairing UI (`LivePairing`), sync engine (`LiveSync`) |
