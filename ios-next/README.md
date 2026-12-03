# Oasis Next iOS app

A clone of `ios/` that grows into the three-lane app (Machine, Workspace, Inbox). It installs beside the current app: bundle `dev.oasis.next`, display name "Oasis Next", URL scheme `oasisnext`. When it is accepted it replaces `ios/`.

## Run

```sh
cd ios-next
xcodegen generate
open OasisNext.xcodeproj   # pick an iPhone simulator, press Run
```

Or build from the CLI:

```sh
cd ios-next && xcodegen generate
xcodebuild -project OasisNext.xcodeproj -scheme OasisNext -destination 'generic/platform=iOS Simulator' -derivedDataPath build build -quiet
```

Needs Xcode 26+ (iOS 26 SDK) and `brew install xcodegen`.

## Design

- **Fonts:** Plus Jakarta Sans, DM Mono, and Bitter (display serif for greetings and empty states).
- **Palette:** Warm paper light mode (`#F9F5E8` canvas, `#1565C0` marine accent) and neutral-cool charcoal dark mode (`#161614` canvas, `#FFF09E` butter accent). Pastel red destructive actions (`#BC5246` / `#E89A8F`).
- **Navigation:** Floating Liquid Glass header circles + slide-out sidebar (no tab bar). Supports Dynamic Type `.xSmall ... .accessibility2`.
- **Deep Link:** Registers the `oasis://` URL scheme (`oasis://connect?host=<MagicDNS>`) so scanning (in the app's Connect screen, or with the Camera) the QR code printed by `oasis setup` or `oasis pair` launches Oasis and pairs directly over Tailscale.

## Files

| File | Holds |
|---|---|
| `project.yml` | XcodeGen spec (`Oasis` app + `oasis://` URL scheme + Tailscale ATS exceptions) |
| `Sources/Theme.swift` | Light and cool dark color tokens, fonts, Iconoir `Icon` |
| `Sources/Components.swift` | Floating glass header, cards, rows, buttons, sheets, segmented controls |
| `Sources/Model.swift` | Observable `AppStore`, per-machine state maps, workspace/repo models, deep link handler |
| `Sources/App.swift` | App entry, slide-out sidebar, navigation stack, toast banner |
| `Sources/Onboarding.swift` | Multi-step Mac setup & Tailscale connect flow |
| `Sources/Home.swift` | Greeting, Workspace Home indicator, setup card, active workspace list |
| `Sources/Greeting.swift` | Dynamic time/weekday greeting copy |
| `Sources/ProfileSettings.swift` | Profile, CLI quotas summary, connected Macs, appearance, GitHub merge settings, per-Mac settings |
| `Sources/MacReadiness.swift` | Power panel (battery, keep awake, display off), Mac status, Mac Setup readiness checks, Daemon address row |
| `Sources/Link.swift` | Link state banner, quota meters per provider account across Macs (`PlanLimitsCard`, `UsageSheet`; `AppStore.usageGroups`), `needsMac` modifier |
| `Sources/Machines.swift` | Connected Macs list card, `MachinePane` switcher, revoke/forget actions |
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
