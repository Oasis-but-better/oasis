# CLI and daemon

The `oasis` command (`daemon/src/cli/main.ts`) and the daemon the iPhone app connects to (`oasis start`, `src/daemon/`). Node >= 25, TypeScript, runtime dependencies `ws`, `yaml`, `ink` and `react`. Command list: [../README.md](../README.md). The wire contract is [../docs/protocol.md](../docs/protocol.md).

```sh
cd daemon && npm ci
npm run build          # dist/cli/main.js
npm run typecheck
npx vitest run         # or: ../scripts/verify.sh --full
```

## Source

| File | Does |
|---|---|
| `cli/main.ts`, `args.ts` | Command dispatch, argument parsing, readline prompts; no arguments on a terminal opens the TUI |
| `cli/setup.ts`, `checks.ts` | `oasis setup`: tool checks, fixes, config, skills, power, hosts |
| `cli/doctor.ts` | `oasis doctor` |
| `cli/updateCmd.ts`, `update.ts`, `slots.ts`, `gitNet.ts`, `stableNode.ts` | `oasis update`; self-update into two slots (`~/.oasis/app`). After the swap the old CLI runs the new build's `oasis update --finish [--restart]` (hidden; used only when the built `dist/cli/update.js` carries `OASIS_UPDATE_FINISH_V1`, because older builds ignore the flag and rerun a whole update): it heals stale job plists and restarts the daemon with the new code, then prints `finish: ok|failed <message>`. An older target falls back to the old CLI's own restart; a capable target that gives no marker (crash, timeout) counts as a failure. A failed finish rolls back, healing plists first. A restart failure names launchd's last exit code and a gone node path. `stableNode.ts` maps a Homebrew Cellar node path to `<prefix>/opt/node/bin/node` for plists and spawns; `update` repoints stale job plists (`doctor` fails on a missing one). A `com.oasis.daemon` or `dev.oasis.update` job of this root whose `main.js` is not `app/current`'s (an early install that ran the source clone build) is stale too: heal rewrites the entry, reloads the job, and reports `<label>: entry <old> -> <new>`; `doctor` fails with "job runs <path>, not the installed build". The skills step pulls the skills repo (`~/skills` or config `skillsRepo`); a missing repo is cloned with gh when signed in (`skills: cloned and linked`), else it fails with `skills: no repo at <path>. Run: gh auth login, then oasis update`; a folder that is not a git repo is reported and never touched; the gh hint shows only for credential failures. `gitNet.ts` runs network git with `GIT_TERMINAL_PROMPT=0` and gh as the credential helper when signed in |
| `cli/skillsCmd.ts`, `../scripts/skills-link.sh` | `oasis skills`; the bash linker (repo from `OASIS_SKILLS_REPO`, default `~/skills`). A real folder that shadows a repo skill (an old copy) is moved to `~/.agents/skills-backup/<timestamp>/` (outside every skills folder) and linked over; `--uninstall` restores it; `--check` reports it as drift (fix: `oasis skills`). Markers: `oasis skills: generated`, backups `.pre-oasis` (old `agent-kit: generated` and `.pre-agent-kit` still recognised) |
| `cli/workspaceCmd.ts`, `wsStore.ts`, `workspace/` | Workspaces in the daemon's store (`listGithubRepos` feeds the TUI repo picker, through `gh`); hosts are applied by `applyHostChoice` (`hostsCmd.ts`) after `workspace.create`, each failure a warning, not a rollback; clone or fork through `gh` (`GitHub.cloneRepo`); local-work check before a delete |
| `cli/hosts.ts`, `hostsCmd.ts`, `trust.ts`, `launchd.ts` | Claude host LaunchAgents (`dev.oasis.claude.<workspace>`; under an `OASIS_HOME` other than `~/.oasis`, `dev.oasis.<8 hex of the root>.claude.<workspace>`, so a dev or temp home never loads over the live job), agy host, trust files, plist generation. `createHostsControl` is the one implementation the CLI and the daemon share: `workspace.create\|update\|archive\|delete` call it, and the daemon reads `host_status` (one `launchctl list`, one `agy remote-control status`, log tails) once a minute |
| `cli/daemonctl.ts`, `logs.ts`, `pair.ts`, `qr.ts`, `tailnetStep.ts` | `oasis start\|stop\|restart\|status\|logs\|pair\|autostart`: the daemon process, its LaunchAgent `com.oasis.daemon`, the pairing link and QR |
| `src/daemon/`, `server/`, `contract/`, `store/` | The daemon: WebSocket server, Tailscale login, snapshot, SQLite store, readiness, keep-awake, machine status |
| `cli/power.ts` | Power policy: pure `decide`, `pmset` settings, root LaunchDaemon `dev.oasis.power` running the root-owned script `/usr/local/libexec/oasis-power-tick` (bash and macOS built-ins, reads `power.json`) every 30 s; lid-open awake is static `sleep 0`, `disablesleep 1` only for lid-closed awake |
| `tui/` | `oasis` with no arguments on a terminal (`cli/main.ts` `wantsTui`): the Ink TUI. `App.tsx` is the shell (left nav, keys `1`-`9`, Tab, `q`; two focus zones: the menu, where Up/Down pick a screen and Enter or Right go in, and the screen, where Esc or Left go back to the menu, only when no field, prompt or `Choose` is open; screen keys stay inactive while the menu has focus; a number key or Tab picks a screen and focuses it; the selected row stays in view, and Up or Down past the first or last row scroll the screen; focus and selection are kept across the remount after a suspended program). Every screen runs with arrows and Enter: screens without rows show an `ActionList` (`ui.tsx`; Enter runs the same code as the letter key), Workspaces and Pairing open a `Choose` of the row's actions on Enter and end the list with screen-level rows (New workspace, Refresh), Setup ends with Run all steps. The letter keys remain; `screens/` hold Overview, Setup, Workspaces, Agents, Update, Skills, Power, Pairing and Logs. Each action runs the CLI's own code as a job (`services.ts`, `jobs.ts`): its output streams into the pane below the screen and its questions become prompts there. The shell fits the terminal and follows a resize: header, nav and key legend stay; the screen scrolls (PgUp/PgDn). One job at a time; a refused action says so. `q` or Ctrl+C while a job runs asks first, then stops the runner's programs (`stopChildren` in `cli/runner.ts`). A program that needs the terminal (`sudo oasis power install`, a sign-in a setup fix starts) runs with the TUI unmounted (`run.tsx`); Ctrl+C there cancels it and the TUI comes back. Pairing revokes through the daemon (`device.revoke` with `token`) when it runs. Setup steps are `SETUP_STEPS` in `cli/setup.ts`; update steps are `updateSteps` in `cli/updateCmd.ts`. Tests: `tui.test.tsx` (ink-testing-library, fake runner) |
| `cli/config.ts`, `paths.ts` | `~/.oasis/config.json`, all paths |
| `cli/runner.ts` | The one way to run a program; tests inject a fake (`cli/testkit.ts`). `binary` returns stdout as base64, `maxBytes` caps it |
| `github/asset.ts` | `gh.asset`: GitHub images for the app's Markdown (PR bodies), read with the Mac's gh sign-in; GitHub hosts only, 10 MB cap, the token never leaves the daemon |

## State

- `~/.oasis/config.json`: machine defaults only: `hosts` defaults, `claudePermissionMode` (default `acceptEdits`), `workspacesRoot`, `skillsRepo`.
- Workspaces, and each one's host choice (`hosts`), live in the daemon's store. `oasis workspace` and `oasis hosts` write there through the daemon's connection (token in `~/.oasis/cli-token`) when it runs, else directly (`cli/wsStore.ts`).
- `~/.oasis/power.json`: the power policy.
- `~/.oasis/data/oasis.db`: the daemon's store. `~/.oasis/logs/`: daemon, host and job logs. `~/.oasis/app/`: update slots.
- Overrides: `OASIS_HOME` (root), `OASIS_USER_HOME` (stands in for `~`). Tests set both to temp dirs.
- Trust edits (`~/.claude.json`, `~/.gemini/antigravity-cli/settings.json`) keep a `.oasis-backup` copy and all other keys, and the file's mode (0600 stays 0600).
- The daemon's keep-awake follows `power.json` when it exists; else `keep_awake` (default `off`).
- `oasis hosts enable|disable --workspace` sends `workspace.update` with `hosts`, as the app does. Without `--workspace` changes only the machine default in config.
