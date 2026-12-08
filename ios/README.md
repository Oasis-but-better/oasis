# Oasis iOS app

The Oasis iPhone app: Workspace, Agents and Settings. It connects to the daemon on a Mac (`oasis start`) to browse workspaces, repositories, pull requests and files, and to see the Mac's readiness and power state. A later pass reshapes it. Bundle `dev.oasis.app`, display name "Oasis", URL scheme `oasis`. It replaced the earlier `ios/` app and the side-by-side "Oasis Next" build (`dev.oasis.next`).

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
OASIS_DEV_HOME=~/.oasis-dev2 OASIS_DEV_PORT=7880 OASIS_DEV_WORKSPACES=~/Scratch/oasis/mac2-ws scripts/dev-daemon.sh run
xcrun simctl launch <sim> dev.oasis.app -connectHost "127.0.0.1:7879,127.0.0.1:7880" -connectToken "$(cat ~/.oasis-dev/dev-token),$(cat ~/.oasis-dev2/dev-token)"
```

Live dev daemons: `-connectHost "127.0.0.1:7879,127.0.0.1:7880" -connectToken "<token1>,<token2>"` pairs with one or more Macs at launch. Start screens: `-start lane:workspace|agents|settings` (Workspace is the default), `tab:<anything>` (opens the Workspace tab), `workspace:<mac>/<id>` (pushes the workspace page on the list), `repo:<mac>/<id>|<owner/repo>` (in a multi-repo workspace, then pushes that repo's page), `workspaceSettings:<mac>/<id>`, `files:<mac>/<id>`, `commitGraph:<mac>/<id>|<repo>`, `repoPRs:<mac>/<id>|<repo>|<state>`, `env:<mac>/<id>|<repo>` (pushes the Environment screen; add `-envCopy 1` to open its Copy sheet from the first other Mac, or `-envSheet add|paste|file|edit:<KEY>` to open the Add sheet, the Add sheet on Paste .env, Edit as file on the first writable file, or the Edit sheet of that key). A bare `<id>` resolves to the first active workspace with that id, in paired-Mac order. Link: `oasis://workspace?mac=<machine id>&id=<id>[&repo=]`.

Needs Xcode 26+ (iOS 26 SDK) and `brew install xcodegen`.

## Design

- **Fonts:** Plus Jakarta Sans, DM Mono, and Bitter (display serif for greetings and empty states).
- **Palette:** Warm paper light mode (`#F9F5E8` canvas, `#1565C0` marine accent) and neutral-cool charcoal dark mode (`#161614` canvas, `#FFF09E` butter accent). Pastel red destructive actions (`#BC5246` / `#E89A8F`).
- **Agent glyphs:** Claude Code (`claudecode`) and Antigravity (`antigravity`) wherever the app names them, drawn in `ink2` like every other row icon (no brand colour). The Agents tab uses the brain glyph.
- **Workspaces:** names only, no letter avatars.
- **Navigation:** Floating Liquid Glass header circles and a native bottom tab bar for Workspace, Agents and Settings, one navigation stack per tab; the selected tab fades in (no sidebar). Supports Dynamic Type `.xSmall ... .accessibility2`.
- **Deep Link:** Registers the `oasis://` URL scheme (`oasis://connect?host=<MagicDNS>`) so scanning (in the app's Connect screen, or with the Camera) the QR code printed by `oasis pair` launches Oasis and pairs directly over Tailscale.

## Files

| File | Holds |
|---|---|
| `project.yml` | XcodeGen spec (`Oasis` app + `oasis://` URL scheme + Tailscale ATS exceptions) |
| `Sources/Theme.swift` | Light and cool dark color tokens, fonts, Iconoir `Icon` |
| `Sources/Components.swift` | Floating glass header, cards, rows, buttons, sheets, segmented controls |
| `Sources/Model.swift` | Observable `AppStore`, per-machine state maps, workspace/repo models, deep link handler |
| `Sources/App.swift` | App entry, `Nav` (lane, workspace, pushed routes), navigation stack, toast banner |
| `Sources/Lanes.swift` | Workspace, Agents and Settings tabs; the Workspace tab's root list (with several Macs paired: one section per Mac, empty ones included, each with a "New workspace on <Mac>" row that preselects that Mac; offline dot), New workspace and Archived |
| `Sources/WorkspaceLane.swift` | Workspace page (`Route.workspace`, pushed from the list): one repo inline; several repos as rows that push each repo page (`Route.repo`), plus Browse files |
| `Sources/AgentsTab.swift` | Agents tab: one Workspaces list with compact Claude and Antigravity switches (a tap opens the workspace page); with several Macs paired, one section per Mac (empty ones included) holds its workspaces and its agent apps and CLIs (version, account, plan); with one Mac, a single Workspaces list then its agent apps and CLIs |
| `Sources/MarkdownView.swift` | Markdown blocks as views; images inline (Markdown and HTML `<img>`, table cells too) with a Quick Look viewer on tap; GitHub images through the Mac's `gh.asset`, other https images directly, relative paths in a workspace file through `fs.read` (images only, 10 MB cap); PR link chip |
| `Tests/` | `OasisTests`: Markdown parser (HTML, images, relative paths), tab navigation, workspace refs |
| `Sources/Onboarding.swift` | Multi-step Mac setup & Tailscale connect flow |
| `Sources/Home.swift` | `MacSetupCard`: one card per Mac with open setup checks, at the top of Settings |
| `Sources/Greeting.swift` | Dynamic time/weekday greeting copy |
| `Sources/Haptics.swift` | Haptic taps and alerts, off when Settings turns Haptics off |
| `Sources/ProfileSettings.swift` | Settings tab (Tailscale profile, Machines, inline GitHub, signed-in devices, appearance, haptics, About, sign-out) and the per-Mac page (agent sign-ins moved to the Agents tab) |
| `Sources/MacReadiness.swift` | Power panel (battery, keep awake, display off), Mac status, Mac Setup readiness checks, Daemon address row |
| `Sources/Link.swift` | Link state banner, `needsMac` modifier |
| `Sources/Machines.swift` | Link state, Mac detail line, `macsNeedingAttention` (Settings badge), revoke/forget |
| `Sources/NewWorkspace.swift` | Multi-select GitHub repo picker (`github.repos`), New Repo builder, live Mac `HostFolderPicker` (`fs.browse`), and live creation progress |
| `Sources/Workspace.swift` | Workspace root view (`RepoView` + `AttachGitHubSheet` for linking local folders to GitHub) |
| `Sources/Agents.swift` | Agent hosts: shared switch state (`HostSwitches`), `HostToggle`, Open in Claude / Antigravity (only while that host runs), and the workspace page's Agents section (switch only; a detail line for an error or "Starting…") over `workspace.update` `hosts` and `host_status` |
| `Sources/WorkspaceManagement.swift` | Workspace settings (rename, folder path, check commands, `AddRepoSheet`, archive, safe `DeleteWorkspaceSheet` with `workspace.inspect`) |
| `Sources/Repos.swift` | `RepoHub`, live repo overview, `repo.fetch`/`pull`/`checkout`, local Mac test runner (`repo.run_check`), PR list, PR body as Markdown with images, & PR merge/close |
| `Sources/Files.swift` | `FileHub`, live workspace file browser (`fs.list`) and chunked file download (`fs.read`), `FilePreviewView` (text panes, else Quick Look), quiet file icons |
| `Sources/FilePreviewViews.swift` | Preview and Source panes: Markdown blocks, JSON tree, sandboxed HTML (`WKWebView`, scripts and network off), coloured source with find |
| `Sources/FilePreviewMarkdown.swift` | Pure Markdown block parser (GitHub HTML: `<img>` to images, other tags dropped) and inline styling (Foundation only) |
| `Sources/FilePreviewJSON.swift` | Pure ordered JSON parser (key order and number text kept, depth limit) and lazy tree rows (Foundation only) |
| `Sources/FilePreviewSyntax.swift` | Pure line-by-line syntax tokenizer with state across lines (Foundation only) |
| `Sources/FilePreviewText.swift` | Pure helpers: file kind by extension, CRLF-safe line split, find (Foundation only) |
| `Sources/Env.swift` | Workspace env files: `EnvView`, a list of variables per file (key in mono, value masked as a fixed `••••••••`, an eye per row through `env.reveal`; tap to edit, long press for Copy value, Edit, Delete; swipe left to delete), a `+` and a `…` menu (Show all values, Edit as file, Paste .env, Copy from <Mac>, Add N keys to the template); `EnvEditSheet` (rename, value hidden until its eye, "In <template>" through `env.template`, delete), `EnvAddSheet` (One or Paste .env, parsed variables listed before saving), `EnvFileEditor` (the whole file, saved with `env.set` `content`), the "Copy from <Mac>" sheet and drift row; each change saves on its own. `env.status` mapping (`repo_env`, memory only) and the pure `envLabel`, `envCopyPlan`, `envParsePaste`, `envEditPlan`, `envKeyProblem`. Values live in `@State` and are cleared when the screen or sheet closes or the app leaves the foreground; a copied value stays on this iPhone's pasteboard for two minutes |
| `Sources/CommitGraph.swift` | `GraphHub`, topological lane commit graph (`repo.graph`) & commit diff viewer (`repo.commit`) |
| `Sources/Live/` | WebSocket client (`DaemonConnection`), wire framing (`Wire`), entity mappers (`Projection`), disk cache (`DiskCache`), `Keychain`, Bonjour (`MacBrowser`), pairing UI (`LivePairing`), sync engine (`LiveSync`) |
