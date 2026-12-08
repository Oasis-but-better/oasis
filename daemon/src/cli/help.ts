// Per-command help: usage, subcommands, flags, one example. `oasis <cmd> --help` and `oasis help <cmd>` print it.

export const COMMAND_HELP: Record<string, string> = {
  setup: `usage: oasis setup

Install and check tools (brew, node, git, gh, Tailscale, claude, agy), link skills, write ~/.oasis/config.json,
and offer autostart, a power profile and the agent hosts. Plain prompts. Safe to rerun.

example: oasis setup`,

  start: `usage: oasis start [--foreground]

Start the daemon the iPhone app connects to. Detached by default.
  --foreground   stay in this terminal (what the autostart agent runs)

example: oasis start`,

  stop: `usage: oasis stop

Stop the daemon.

example: oasis stop`,

  restart: `usage: oasis restart

Stop the daemon, then start it.

example: oasis restart`,

  status: `usage: oasis status

Show whether the daemon runs, its pid and port.

example: oasis status`,

  logs: `usage: oasis logs [--follow] [-n <lines>]

Print the daemon log.
  --follow, -f   keep printing new lines
  -n <lines>     last N lines

example: oasis logs -n 100 --follow`,

  pair: `usage: oasis pair [--list] [--revoke <id>]

Show a Tailscale QR link to pair the iPhone app.
  --list          paired devices
  --revoke <id>   remove a paired device

example: oasis pair --list`,

  autostart: `usage: oasis autostart on|off

on: launchd agent that starts the daemon at login and restarts it after a crash. off: remove it.

example: oasis autostart on`,

  doctor: `usage: oasis doctor

Check tools, sign-ins, skills links, power state, launchd jobs and disk. Exit 1 on a problem.

example: oasis doctor`,

  update: `usage: oasis update [--ref <git-ref>] [--no-fetch]
       oasis update --schedule on|off

Upgrade tools, agents, skills and Oasis itself.
  --ref <git-ref>      update Oasis to this ref
  --no-fetch           skip the git fetch
  --schedule on|off    daily update LaunchAgent

example: oasis update --schedule on`,

  skills: `usage: oasis skills [install|--check|--uninstall] [--repo <path>]

Link the skills repo into the agents.
  install       link (default)
  --check       report drift, change nothing
  --uninstall   remove the links
  --repo <path> skills repo (default ~/skills)

example: oasis skills --check`,

  workspace: `usage: oasis workspace new <name> [--repo owner/name ...] [--create owner/name] [--public]
       oasis workspace add <path> [--name <name>]
       oasis workspace list
       oasis workspace remove <name> [--delete]

A workspace is a folder the agents work in.
  new       make a folder, clone repos into it (--create makes a new GitHub repo; private unless --public)
  add       register an existing folder
  list      show workspaces
  remove    forget a workspace; --delete also removes its folder

example: oasis workspace new pebble --repo you/pebble-api you/pebble-web`,

  env: `usage: oasis env [<workspace> [<repo>]]
       oasis env set <workspace> <repo> KEY [--file <path>] [--exclude] [--template]
       oasis env unset <workspace> <repo> KEY [--file <path>] [--template]
       oasis env template <workspace> <repo> [--file <path>] [--remove KEY]...

The .env files of cloned repos. Values live only in each repo's .env (mode 600) on this Mac.
  oasis env           what is set and what is missing, per repo
  oasis env <ws> <repo>   each key: set, missing (empty in .env) or template only (not in .env yet)
  set       asks for the value with no echo (or reads it from stdin when piped). Never put it in an argument.
  --file    the .env to change, relative to the repo; needed when the repo has several
  unset     removes the key from the .env
  template  adds every key that is only in .env to the template (.env.example) as KEY=, never a value;
            --remove KEY (repeatable) removes keys from the template instead. Oasis never stages or commits it.
  --template  with set or unset: also add the key to, or remove it from, the template
  --exclude add the file to this clone's .git/info/exclude when git does not ignore it (.gitignore is not touched)

example: oasis env set pebble you/pebble-api API_KEY`,

  hosts: `usage: oasis hosts [status|enable|disable] [claude|agy] [--workspace <name>]

The agents' own remote-control hosts (Claude: one launchd job per workspace; Antigravity: one per machine).
  status    default; show defaults and per-workspace state
  enable    turn a host on
  disable   turn a host off
  --workspace <name>   change that workspace. Without it, only the machine default in config changes.

example: oasis hosts enable claude --workspace pebble`,

  power: `usage: oasis power [status]
       oasis power set server|laptop|always
       oasis power rule power|battery lid-open|lid-closed awake|sleep
       oasis power rule power|battery display <minutes>
       oasis power rule battery floor <percent>
       sudo oasis power install | uninstall

When this Mac may sleep. The policy lives in ~/.oasis/power.json.
  status     Mac kind, source, lid, battery, rule, SleepDisabled
  set        save a profile: server (awake on power), laptop (macOS defaults), always
  rule       change one field of the policy
  install    root: apply settings and install the root tick job; uninstall removes it

example: oasis power set server`,
};
