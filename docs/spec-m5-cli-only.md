# M5: Oasis becomes a CLI for Mac setup (with the daemon and app kept)

## Why

Claude Code (`claude remote-control`) and Antigravity (`agy remote-control`) now let the phone start sessions on this Mac.
Oasis no longer runs agents. It sets the Mac up, keeps it in the right power state, keeps tools and skills current,
and creates workspaces the agents can see.

## Shape

One command, `oasis`, plus launchd jobs, and the daemon (`com.oasis.daemon`) the iPhone app connects to. No inbox, no agent runs, no TUI lanes (see "Scope change").

| Command | Does |
|---|---|
| `oasis setup` | Install and check tools (brew, node, git, gh, Tailscale, claude, agy), link skills, write `~/.oasis/config.json`, offer power profile and agent hosts. Plain prompts (readline), no Ink. Safe to rerun. |
| `oasis doctor` | Check tools, sign-ins (`gh auth status`, claude, agy), skills links (`skills --check`), power state, launchd jobs, disk. Exit 1 on a problem. |
| `oasis update` | `brew upgrade` of the listed tools, update claude and agy, `git pull` of `~/skills`, re-link skills, update Oasis itself (existing update path). `oasis update --schedule on|off` installs a daily LaunchAgent `dev.oasis.update`. |
| `oasis skills [install\|--check\|--uninstall] [--repo <path>]` | The skills linker, moved here from `skills/agent-kit/scripts/install.sh`. Default repo `~/skills`. Behaviour unchanged. |
| `oasis workspace new <name> [--repo owner/name ...]` | Create `~/Workspaces/<name>` (root from config) in the daemon's workspace store. Clone each repo with `gh repo clone`; for a repo the owner does not own, `gh repo fork --clone` so `upstream` is set. `--create owner/name` creates a new GitHub repo. |
| `oasis workspace add <path>` / `list` / `remove <name>` | Register an existing folder; list; unregister (never deletes files; `--delete` moves to Trash after a local-work check). |
| `oasis hosts [status\|enable\|disable] [claude\|agy] [--workspace <name>]` | Manage the agents' own remote-control hosts as launchd jobs (below). |
| `oasis power [status\|set <profile>\|rule ...\|install\|uninstall]` | Power policy (below). |
| `oasis start\|stop\|restart\|status\|logs\|autostart\|pair` | The daemon and its pairing link, as before. |

Workspaces stay plain folders. The registry is the daemon's workspace store (SQLite, `~/.oasis/data/oasis.db`), the one the app shows.
`workspace new|add|remove` send the existing workspace commands over the daemon's local connection when it runs (a CLI token in `~/.oasis/cli-token`),
and run the same handlers against the store directly when it does not. `list` reads the store. Each workspace carries its host choice
(`hosts: { claude?, agy? }`, part of the workspace record, set by `workspace.create|update` and `oasis hosts`), so the app can show and toggle it.
`~/.oasis/config.json` keeps only machine defaults: `hosts` defaults, `workspacesRoot`, `claudePermissionMode`, `skillsRepo`. Power policy is `power.json`.

## Agent hosts

Findings (docs fetched 2026-12-06):

- Claude: `claude remote-control` works from the CLI alone (https://code.claude.com/docs/en/remote-control.md).
  Server mode spawns new sessions on demand from the phone or claude.ai, in its own folder (`--spawn same-dir|worktree|session`).
  One server serves one folder. A new folder needs its own server.
  Long-lived tokens (`setup-token`, `CLAUDE_CODE_OAUTH_TOKEN`) are refused: the Mac needs a full `claude auth login`.
  An untrusted folder exits with `Workspace not trusted` when no terminal is attached. No launchd support is documented.
  The process exits after ~10 minutes offline; `--continue` reattaches within ~4 hours.
- Antigravity: `agy remote-control start --name <name>` runs a daemon from the CLI alone, one per machine,
  as a LaunchAgent that starts at login (https://antigravity.google/docs/remote-control.md). Which folders it offers is undocumented.

Design:

- Claude: one LaunchAgent per workspace, `dev.oasis.claude.<workspace>`, running
  `claude remote-control --name <workspace> --spawn worktree --permission-mode <config, default acceptEdits>`
  (`--spawn same-dir` when the workspace folder is not a git repo), `WorkingDirectory` = the workspace,
  `KeepAlive` true, `ThrottleInterval` 30, logs in `~/.oasis/logs/claude-<workspace>.log`.
  `oasis workspace new` and `add` ask per agent (or take `--claude`/`--no-claude`, `--agy`/`--no-agy`; defaults from
  `hosts` in config): Claude yes → trust the folder and enable its LaunchAgent; Antigravity yes → trust the folder and make
  sure the one agy daemon is running. `oasis hosts enable|disable claude --workspace <name>` changes it later. Without `--workspace` it changes only the machine default in config.
- `oasis setup` installs claude and agy, checks each is signed in (prints the login command if not; never signs in for the owner),
  then asks whether to turn on each agent's remote-control host and saves the answer as the default in config.
- Trust: before the first start, Oasis marks the workspace trusted in `~/.claude.json`
  (`projects[<path>].hasTrustDialogAccepted = true`, written with jq-style read-modify-write and a backup).
  This is undocumented: `oasis doctor` reports a host that exits with `Workspace not trusted`.
- Antigravity: `oasis hosts enable agy` runs `agy remote-control start --name <hostname>`; status and disable wrap
  `agy remote-control status|stop`. Oasis adds new workspaces to `trustedWorkspaces` in
  `~/.gemini/antigravity-cli/settings.json` (backup first).
- Both hosts start at login. After a reboot the Mac needs a login: `oasis doctor` warns when auto-login is off.
  Auto-login and FileVault exclude each other; the owner chooses.

## Power

Two kinds of Mac: desktop (no battery, no lid: Mac mini, Studio) and laptop. Detected by `pmset -g batt` (InternalBattery) and `ioreg -r -k AppleClamshellState`.

Policy in `~/.oasis/power.json`:

```json
{
  "power":   { "lidOpen": "awake", "lidClosed": "awake", "displaySleepMin": 10 },
  "battery": { "lidOpen": "awake", "lidClosed": "sleep", "displaySleepMin": 5, "floorPercent": 20 }
}
```

- `awake`: the system does not sleep; the display still sleeps after `displaySleepMin`.
- `sleep`: macOS default behaviour.
- `floorPercent`: on battery below this, the Mac may sleep whatever the rule says.
- A desktop Mac uses `power` only (`lidClosed` ignored).

Profiles for `oasis power set`: `server` (all awake on power, battery lid-open awake, lid-closed sleep),
`laptop` (macOS defaults everywhere), `always` (all awake, floor still applies).

Mechanism:

- Static settings applied once: `pmset -c displaysleep N`, `pmset -b displaysleep N`, `pmset -a disksleep 0` when any rule is awake;
  desktop also `autorestart 1` and `womp 1`; `pmset -c sleep 0` / `-b sleep 0` per rule.
- Lid-open awake is the static `sleep 0`. Lid-closed awake needs `pmset -a disablesleep 1`, which changes with the state.
  A root LaunchDaemon `dev.oasis.power` (`/Library/LaunchDaemons`) runs the root-owned script
  `/usr/local/libexec/oasis-power-tick` (root:wheel 0755) every 30 s (`StartInterval`). The script uses bash and macOS built-ins only,
  reads the owner's `power.json` (path baked in at install), reads source, lid and battery %, computes the wanted `disablesleep`
  with the same rules as `decide`, and calls `pmset` only when it differs. It also sets `pmset -b sleep` to 0 when the battery lid-open rule is awake
  and the charge is at or above the floor, else 1; the floor applies to lid-open too. A missing or invalid policy means no awake. The root job runs no user-writable code. Log: `/var/log/oasis-power.log`.
- `sudo oasis power install` writes the script (atomically; refuses a symlink), the LaunchDaemon and the static settings; `uninstall`
  removes script and plist and restores `disablesleep 0`. Without sudo, `power set` saves the policy and prints the one command to run.
- The daemon's keep-awake (`caffeinate`) follows the policy when `power.json` exists (awake on the current source with lid open: hold;
  else none); otherwise `keep_awake` decides, default `off`.
- `oasis power status`: Mac kind, source, lid, battery, current rule, `SleepDisabled`, assertions summary.
- The decision is a pure function `decide(state, policy) -> { disablesleep }`, unit-tested over every case.

## Delete (recoverable from git history; tag `pre-cli-only` on the last main before this change)

- Daemon: `inbox/`, `agents/`, `mcp/`, `terminal/`, `tui/` (setup moves to plain prompts in `cli/`), `github/handoff.ts`,
  usage/quota, desktop-app opener, Codex and Kimi code, `terminal`, `mcp-mail`. `server/`, `contract/`, `store/`, `daemon/` and pairing stay (see "Scope change").
- iOS: the inbox, thread, composer, handover, terminal and quota screens.
- Docs: `spec-m1-*`, `spec-m2-*`, `spec-m3-*`, `spec-m4-*`, `spike-d0-*`. `protocol.md` and `connection-and-cache.md` stay, trimmed.
- Dependencies no longer used (`ink`, `react`, `node-pty`, `@modelcontextprotocol/sdk`, `ink-testing-library`, `zod`). `ws` and `yaml` stay.
- `install.sh` stays: it installs the CLI. The daemon keeps its LaunchAgent `com.oasis.daemon`; `oasis setup` offers autostart and there is no unload step.

## Tests

- Pure logic unit-tested with a fake runner: power `decide`, plist generation, workspace clone/fork choice, config read/write,
  trust-file edits (backup written, other keys kept), skills command argument passing.
- The skills linker keeps its bash form; a test runs `--check` against a temp HOME and temp repo.
- `scripts/verify.sh`: typecheck + tests + the iOS build and tests (the iOS step stays).

## Scope change (owner, 2026-12-06): the app stays

The iPhone app stays as the remote control for setup. Steering sessions happens in the Claude app and antigravity.google.
The daemon process, server, contract, store and pairing stay so the app can connect. This PR removes the inbox, agent
runner, handover, terminal, TUI lanes, Codex/Kimi, quotas and the desktop-app opener on both sides.
A second PR reshapes the app to two tabs:

- Workspaces: list, new (clone/fork/create), add, remove; per workspace a Claude and an Antigravity toggle with host
  status, and a button that opens the session in the Claude app or antigravity.google.
- Mac: power profile and rules, doctor results, update now, host status, paired devices.
- File browser (view and download files), commit graph and git actions: unlinked from navigation, code and daemon
  commands kept. Owner decides in a later sprint, after real use, whether to bring them back or cut them.

## Out of scope

- Reshaping the app (second PR). Changing the skills repo (separate PR there: remove its installer, point docs to `oasis skills`).

## Open, to test on the Mac mini

- Does a pre-set `hasTrustDialogAccepted` let `claude remote-control` start headless?
- Which folders the Antigravity dashboard offers, and whether `trustedWorkspaces` controls it.
- Does `claude remote-control` under launchd keep its login (keychain) after a reboot with auto-login?
- Whether macOS sleeps when `disablesleep` drops to 0 with the lid already closed (unplug while closed).
- Unconfirmed: `claude update` and `agy update` as the update commands. `oasis update` runs both and skips a tool that is not installed; check that `agy update` exists.
