# Oasis

A command line tool and a small daemon for one Mac, plus an iPhone app that connects to the daemon.

The CLI sets the Mac up once, keeps it in the right power state, keeps tools and skills current, and creates workspaces that Claude Code and Antigravity can see. The daemon serves workspaces, repositories and Mac readiness to the iPhone app over Tailscale.

Oasis does not run agents. Claude (`claude remote-control`) and Antigravity (`agy remote-control`) host phone sessions themselves. Oasis installs, configures and supervises those hosts.

## Commands

Run `oasis` with no arguments in a terminal to open the TUI: nine screens (Overview, Setup, Workspaces, Agents, Update, Skills, Power, Pairing, Logs) that run the commands below, keyboard first, with the keys shown on each screen. Arrows, Enter and Esc are enough: Up/Down pick a screen in the left menu, Enter or Right go in, Enter runs an action or opens a row's actions, Esc or Left go back. The letter keys still work; a number key or Tab picks a screen and goes into it. Down past the last row scrolls the screen. Steps that need sudo or a sign-in step aside to the plain terminal and come back. Piped, or with `--help`, `oasis` prints the help. Every command below still works on its own, for scripts.

| Command | Does |
|---|---|
| `oasis` | The TUI (a terminal only). |
| `oasis init [--yes]` | Guided `@clack/prompts` onboarding: checks tools, Seatbelt/Docker sandboxes, and offers setup for missing dependencies. |
| `oasis setup` | Install and check tools (brew, node, git, gh, Tailscale, claude, agy), link skills, write `~/.oasis/config.json`, offer autostart, a power profile and the agent hosts. Safe to rerun. |
| `oasis doctor` | Check tools, sign-ins, skills links, daemon, power, launchd jobs and disk. Exit 1 on a problem. |
| `oasis update` | Upgrade tools, claude and agy, pull and re-link `~/skills` (git never prompts; gh's token is used when signed in), repoint launchd jobs whose node path is gone or pinned to a Homebrew Cellar version, update Oasis (restarts the daemon; the new build finishes the update itself, see `daemon/README.md`). A brew link-step error with the new version in place is a warning (`brew link --overwrite node`). `--schedule on\|off` runs it daily. |
| `oasis skills [install\|--check\|--uninstall] [--repo <path>]` | Link skills into Claude Code, Antigravity and Codex, register `~/skills` as an Oasis workspace, and grant Claude/Antigravity permission to read/edit it across all workspaces. Default repo `~/skills`. |
| `oasis workspace new <name> [--repo owner/name ...] [--create owner/name]` | Create `~/Workspaces/<name>`, clone repos (fork those you do not own). |
| `oasis workspace add <path>` / `list` / `remove <name> [--delete]` | Register, list, unregister a folder. `--delete` moves the folder to the Trash. |
| `oasis env [<workspace> [<repo>]]` | Per repo: how many keys of its `.env` are set, and which are missing. With a repo, each key as `set`, `missing` or `template only`. |
| `oasis env set <workspace> <repo> KEY [--file <path>] [--exclude]` | Set one key in the repo's `.env`. The value is asked with no echo (or read from stdin when piped), never an argument; `KEY=value` is refused. `--file` is needed when the repo has several env files. `--exclude` adds the file to this clone's `.git/info/exclude` when git does not ignore it. |
| `oasis env unset <workspace> <repo> KEY [--file <path>] [--template]` | Remove a key from the repo's `.env`. `--template` also removes it from the template next to it. |
| `oasis env template <workspace> <repo> [--file <path>] [--remove KEY]...` | Add every key that is only in `.env` to the template (as `KEY=`, never a value); `--remove KEY` (repeatable) deletes keys from the template. `oasis env set ... --template` adds the key to the template too. Oasis never stages or commits the template. |
| `oasis hosts [status\|enable\|disable] [claude\|agy]` | Manage machine-wide remote-control host serving (`serve_claude`, `serve_agy` in daemon settings). |
| `oasis power [status\|set <profile>\|rule ...\|install\|uninstall]` | Power policy: `server`, `laptop` or `always`. |
| `oasis start [--foreground]`, `stop`, `restart`, `status`, `logs`, `autostart on\|off` | The daemon the iPhone app connects to. |
| `oasis pair [--list] [--revoke <id>]` | Tailscale QR link for the iPhone app, paired devices. |

The app renders PR descriptions and Markdown files with their images. Private GitHub images come through the daemon's `gh.asset` read, signed in as the Mac's `gh` account ([docs/protocol.md](docs/protocol.md)). The daemon watches tracked GitHub repos with conditional requests (`If-None-Match`) to surface human PR reviews/comments (`pr_review`, with optional `reviewHook` in `~/.oasis/config.json`, off by default) and safely clean up merged branches/worktrees and fast-forward default branches (plus re-link `~/skills` when it merges).

Cloning a repo (`workspace new --repo`, the app, the TUI) copies each ignored `.env.example` (or `.env.sample`, `.env.template`) to `.env` with mode 600 when no `.env` exists. Values live only in that file on each Mac: never in the database, config, logs or the daemon's frames, except the answer to the app's own reveal request. In the TUI, key `v` on a workspace opens Environment.

When `serve_claude` is on in machine settings, Oasis automatically maintains one `claude remote-control` LaunchAgent per active workspace (in the repo with `--spawn worktree` for single-repo workspaces, else in the workspace folder with `--spawn same-dir`). When `serve_agy` is on, Oasis trusts every active workspace folder in `~/.gemini/antigravity-cli/settings.json` and keeps `agy remote-control` running. In the TUI, New workspace > Clone GitHub repos opens a picker of your GitHub repos (newest first, type to filter, Space marks several, `Type owner/name` for others).

## Install

```sh
brew install node gh && gh auth login   # the repo is private: gh signs git in
gh repo clone Oasis-but-better/oasis ~/.oasis/source && ~/.oasis/source/install.sh
oasis setup
```

Needs Node 25 or newer and git. Claude and Antigravity sign-in is yours: `oasis setup` prints the login command and never signs in for you.

`oasis setup` installs the Claude Code and Antigravity CLIs only, not the desktop apps, with the vendors' native installers (`curl -fsSL https://claude.ai/install.sh | bash`, `curl -fsSL https://antigravity.google/cli/install.sh | bash`; both put the binary in `~/.local/bin` and self-update, which `oasis update` runs). The CLI alone is a complete install: Oasis looks in `~/.local/bin` when PATH lacks it, adds that folder to the PATH of its LaunchAgents (`oasis update` heals older jobs; `oasis doctor` warns when a job lacks it or a host last exited non-zero), and never needs the app. Nothing runs without your confirmation.

## Layout

| Path | Holds |
|---|---|
| `daemon/` | The CLI and the daemon (Node, TypeScript). [daemon/README.md](daemon/README.md) |
| `ios/` | The iPhone app (SwiftUI). [ios/README.md](ios/README.md) |
| `docs/` | Daemon and app contract, specs. [docs/README.md](docs/README.md) |
| `install.sh` | Builds the CLI and writes the `oasis` shim in `~/.local/bin`. |
| `scripts/verify.sh` | The gate: typecheck, tests, iOS build and tests. |

The inbox, agent runs, handover and phone terminal of earlier versions are in git history: tag `pre-cli-only`.
