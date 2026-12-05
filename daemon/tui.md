# Terminal UI

Typing `oasis` opens the keyboard-driven Ink TUI for Mac setup, workspace management, and daemon settings. `↑`/`↓` navigate, `→`/`Enter` open or select, `←`/`Esc` go back, `/` filters lists where supported, `q` quits.

## Shell and lanes

Three lanes, switched from anywhere except while a text field has focus:

| Key | Action |
|---|---|
| `1` | Machine lane |
| `2` | Workspace lane |
| `3` | Inbox lane |
| `s` | Settings |
| `w` | Workspace picker, with unread counts (from `snapshot.threads` and live `thread` frames) |

The header shows the lanes, the current lane and the current workspace. `oasis` opens the Setup Wizard on first run, then the Machine lane.

## Inbox lane (`3`)

Threads of every workspace of this Mac, newest first (`w` sets the current workspace for the Workspace lane and is the default for a new ask). Filters All, Unread, Done; `f` cycles. Rows show a `●` for unread, the agent, the workspace name, age, the ask (first line), and the reply preview, `Sent`, or `<Agent> is on it`. The list comes from `snapshot.threads`, live `thread` and `message` frames, and `inbox.threads` reads without `workspace`.

| Key | Action |
|---|---|
| `Enter` / `→` | Open the thread (sends `inbox.read`) |
| `c` or `@` | New ask: pick an agent (enabled in at least one workspace), pick the workspace (the current one is preselected; only workspaces where the agent is on), type the text, `Enter` sends `inbox.send` |
| `f` | Next filter |

**Thread view** (`Thread.tsx`): owner messages, `<Agent> worked N min`, agent replies as terminal Markdown (`markdown.tsx`: bold headings, lists, `[x]`/`[ ]` task boxes, aligned tables, dimmed code, quotes, `[image: alt]`), the PR link, attachment names with a sha prefix (images do not open in the TUI), dimmed system notes.

| Key | Action |
|---|---|
| `r` | Reply (`inbox.reply`) |
| `R` | Reply in a new session (`fresh: true`) |
| `d` / `o` | Mark done / reopen |
| `F` | Forward to another enabled agent |
| `i` | Session details (`inbox.session`: runs, outcomes, denials, resume command); `Esc` returns |
| `Esc` / `←` | Back to the list |

Agents are enabled when the workspace `agents` flag says so, or, with no flag, when that CLI is installed (`worker_clis`).

## Machine lane

Mirrors the iOS Machine lane: Mac name and model, daemon version and uptime, host, Tailscale, keep-awake; agents (`claude-code`, `codex`, `antigravity`) installed and signed in; GitHub sign-in; shared browser (`later`) and push (`off`) rows; the workspaces list with repo counts (and unread counts when available). Below the list: `+ New workspace` (opens the Workspace lane, where the create flows live), `Pair device` (Settings, Devices & pairing) and `Settings`.

## Setup Wizard (`oasis setup`)

1. **Startup & core features:** Checks required startup tools (`node >= 25`, `git`), core feature tools (`gh`, `tailscale`), and optional `xcodebuild`, with built-in install and login actions (`brew install gh`, `gh auth login`, `brew install --cask tailscale`, `open -a Tailscale`).
2. **Agent CLIs & skills (optional):** Skippable step showing `claude-code`, `antigravity`, `codex`, and `agent-kit` skills (`~/.agents/skills`), with built-in install and sign-in actions for any you want to enable.
3. **Workspace Home:** Confirms `~/Workspaces` (or existing `~/Oasis`) and initializes `~/.oasis/{data,logs}`.
4. **Tailscale & autostart:** Checks Tailscale status, displays the scannable Unicode QR code (`oasis://connect?host=<MagicDNS>`) alongside power settings and LaunchAgent autostart (`oasis autostart on`).

## Settings (`s`)

Readiness checks, `Agent Quotas & CLIs` (usage windows, accounts, dev tools, custom Claude/Codex config folders), Keep Awake, GitHub merge defaults (`squash` / `merge` / `rebase` + delete branch), display name & folders, LaunchAgent autostart, Daemon status/restart/logs, iPhone terminal (on/off, approve or revoke each device), Devices & pairing (Tailscale QR & 6-digit pairing codes), self-updates, and `Run setup wizard`.

## Workspaces (Workspace lane)

- **Workspaces:** Filter with `/`, create workspaces (clone GitHub repos, create new GitHub repos, or register local folders), inspect repo git status & branches (`Fetch`, `Pull`, `Switch branch`), rename workspaces, add/remove/attach repos (with Public/Private choice), configure and run repo test checks, archive, restore, or safely delete workspaces (with unpushed-work inspection).
  - **Workspace lane** (`Open workspace` in a workspace, component `WorkspaceLane`): sub-tabs switched with `←`/`→` or `Tab`/`Shift+Tab`. **Repos** (branch, changed count, ahead/behind, open PRs; `Enter` for Fetch, Pull, Switch branch; `r` refresh), **Git** (commit log with an ASCII graph, hash, subject, author, age, branch labels; `r` next repo, `m` older commits), **Files** (folder tree, `Enter` opens a folder or a read-only pager for a text file, `h`/`Backspace` up), **Terminal** (the folder path to `cd` into; no embedded terminal), **Agents** (`↑`/`↓`, `Enter` or `Space` toggles: one switch per agent, then the two pre-approved switches, sent as `workspace.update` `agents` / `preapproved`). It reads `repo.overview`, `repo.graph`, `fs.list`, `fs.read` only.
