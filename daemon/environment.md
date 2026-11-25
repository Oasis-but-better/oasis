# Workspace environment

How a workspace gets a working dev environment with secrets that no agent ever holds. The user enters values once, in the app or on the Mac; the lead finds out what is needed and asks; Oasis runs the commands that need the values. Modeled on Codespaces (`devcontainer.json` declares secrets by name, the user is prompted), GitHub Actions secrets (write-only, masked in logs) and Codex cloud environments (secrets exist only while the setup script runs, never for the agent).

The rule: repos, agents and logs know names; only the user and the process Oasis starts know values.

## Pieces

| Piece | Where | Who sees values |
|---|---|---|
| Manifest | `.oasis/env.yml` in each repo, committed | nobody: names only |
| Vault | `~/.oasis/data/vault.enc`, AES-256-GCM, master key in the Keychain behind `oasis-vault` | the daemon, in memory |
| Portal | app: workspace menu → Environment; Mac: `oasis env` | the user types them; never shown back |
| Lead tools | `oasis.env_propose`, `oasis.env_request`, `oasis.env_status` | names and status only |
| Run profiles | `oasis run <profile>` from any worker or lead shell | the started process only; output redacted |

## Manifest: `.oasis/env.yml`

One per repo. The lead writes it as a normal edit (a worker task or a lead proposal the user approves); it is reviewed in the PR like any file. Values never appear in it.

```yaml
version: 1
vars:
  - name: STRIPE_SECRET_KEY
    kind: secret            # secret | config
    purpose: Stripe test-mode API key for checkout tests
    required: true
    where: https://dashboard.stripe.com/test/apikeys
    tier: test              # test | dev | production (production is refused by the portal unless the user overrides)
  - name: API_BASE_URL
    kind: config            # config values are not secret: Oasis may write them into an untracked .env
    purpose: Backend base URL for the app in the simulator
    default: http://localhost:8000
setup:                      # run once per worktree by the daemon, with the values, after the user approves the script
  - brew bundle --file=Brewfile
  - npm ci
profiles:
  test:
    run: npm test
    needs: [STRIPE_SECRET_KEY]
  dev:
    run: npm run dev
    needs: [STRIPE_SECRET_KEY, API_BASE_URL]
    service: true           # keeps running; `oasis run dev` returns once `ready` matches or after 60 s
    ready: "Listening on"
  ios-test:
    run: xcodebuild test -scheme Pebble -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
    needs: [API_BASE_URL]
```

- Names: `[A-Z_][A-Z0-9_]*`. A workspace's environment is the union of its repos' manifests; the same name in two repos is one value.
- `setup` and every profile `run` are shown to the user before they first run, and again after any change (hash of the command text). An unapproved command does not run.

## Vault and `oasis-vault`

- `oasis-vault` is a small Swift program in `daemon/vault/`, built by `oasis setup` and `oasis update`, codesigned with the user's Apple Development identity (`security find-identity -p codesigning`; the setting `vault_identity` picks one when there are several), installed at `~/.oasis/bin/oasis-vault`.
- It owns one Keychain item (service `dev.oasis.vault`, account `master`, 32 random bytes) whose access list trusts only itself. Any other reader, including `security find-generic-password`, makes macOS show a prompt naming that program.
- It gives the master key only to the running daemon: its parent's pid must equal the pid in `~/.oasis/daemon.pid`, the parent's executable must be the node binary recorded at setup, and the parent's arguments must be exactly the daemon's start command (no extra node flags, no `NODE_OPTIONS`). It logs each release and each refusal to `~/.oasis/logs/vault.log`.
- The daemon asks once at start and keeps the key in memory. `vault.enc` holds `{workspace → {name → {value, set_at, tier}}}` plus the `oasis` scope for Oasis's own keys (Groq, the lead's API key), which move here from the Keychain items in `credentials.ts` on first start (the old items are deleted after a verified copy).
- Without a signing identity, setup says so and falls back to the Keychain item trusting `/usr/bin/security` (today's protection), and readiness shows a warn.
- **Limit, stated plainly:** an agent that runs as the same macOS user without a sandbox could in principle change Oasis's own files. The helper stops casual and accidental reads (shell history, `security`, config files) and makes deliberate ones visible; it is not a boundary against a hostile agent. That needs workers under a separate macOS user (not built).

## Portal

- **App:** workspace menu → Environment. One row per manifest variable: name, purpose, repo, status (`set` with date, `missing`, `default`), and Set / Replace / Remove. A set value is never shown again. Setting uses a secure field sheet; the value travels once in `env.set` over the paired link (Tailscale WireGuard plus the device token) and is never logged, echoed or cached on the phone.
- The page also lists profiles and the setup script with their approval state, and a "Check environment" button (`env.check`).
- **Mac:** `oasis env list <workspace>`, `oasis env set <workspace> <NAME>` (reads the value from a hidden prompt or stdin, never argv), `oasis env remove`, `oasis env approve`.
- Production guard: a value that looks live (`sk_live_`, `rk_live_`, `ghp_`/`github_pat_` with an admin scope is not checkable, so only known prefixes) or a var with `tier: production` needs a second confirm.

## Lead tools

- `oasis.env_propose {repo, manifest}`: the lead proposes a manifest after reading the repo (`.env.example`, xcconfig, `Package.swift`, `package.json`, compose files, README). Pauses; the user sees it as a card and approves; the daemon then writes `.oasis/env.yml` through a worker-free commit on a branch and opens a PR (or the lead starts a worker to do it).
- `oasis.env_request {names[], note}`: shows an "Environment needed" card that opens the portal on those rows. Pauses until the user finishes or dismisses.
- `oasis.env_status`: returns each name's status and each profile's approval and last result. Never a value.
- The lead's prompt gets one line: environment values exist only in the vault; never ask the user to paste them in chat; use `env_request`.

## Run profiles

- `oasis run <profile> [--repo <id>]` is a thin client. It finds the daemon socket and sends `env.run` with the task token from `OASIS_TASK_TOKEN` (set by Oasis in every worker and vendor-lead environment; scoped to one workspace; can only run approved profiles and read status). Without a token it works from the user's own terminal on the user's device token.
- The daemon starts the profile's command itself: cwd = the caller's worktree (from the token), env = the allowlisted environment plus the profile's `needs`, outside the worker's sandbox and process tree.
- Output streams back to the caller with every vault value replaced by `[NAME]`, including its base64, base64url, URL-encoded and hex forms. The same scrubbing covers raw logs and events (`RawLog` already takes `secrets`).
- `service: true` profiles keep running under the daemon, one per worktree and profile, stopped with the task or `oasis run --stop <profile>`; the command returns the ready line and any `http://localhost:<port>` it printed.
- Config values (`kind: config`) are also written to `.oasis/.env.local` in the worktree (gitignored by Oasis's own exclude file), so ordinary tools work. Secrets never touch the worktree.
- Sandboxes: Claude Code's `excludedCommands` and Codex's `isDevToolCommand` add `oasis run *`. Workers' rules gain one line: use `oasis run <profile>` for anything that needs environment values; never look for the values.

## Read blocks and paste guard

- Claude Code's sandbox settings add `filesystem.denyRead` for `~/.zshrc`, `~/.zprofile`, `~/.bashrc`, `~/.bash_profile`, `~/.zsh_history`, `~/.bash_history`, `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.gemini/**/mcp_config.json`, `~/.codex/auth.json`, `~/.oasis`, and `**/.env*` except `.env.example`. Codex and Antigravity have no read blocks; the manifest flow keeps secrets out of files instead.
- Paste guard: a `chat.send` text containing a known secret shape (`sk-`, `sk_live_`, `sk_test_`, `ghp_`, `github_pat_`, `xox[bp]-`, `AKIA[0-9A-Z]{16}`, `AIza[0-9A-Za-z_-]{35}`, a JWT, or any current vault value) is stopped before it reaches the lead or the log. The app gets `{error: "looks_like_secret", name_hint}` and offers to store it in the vault instead.

## Gemini CLI

Dropped. Antigravity covers Google. The provider id `gemini` leaves `WORKER_PROVIDERS`, the ACP table, probes, docs and the app; a stored `gemini` setting or task row is ignored on load.

## Contract (protocol.md)

- Commands: `env.list {workspace}` → `{vars, profiles, setup}` status only; `env.set {workspace, name, value}`; `env.remove {workspace, name}`; `env.approve {workspace, repo, kind: profile|setup, name?, hash}`; `env.check {workspace}`.
- State: entity `env` (id = workspace) `{vars: [{name, kind, purpose, repo, required, tier, status, set_at?}], profiles: [{repo, name, approved, last?: {ok, at}}], setup: [{repo, approved}]}`.
- Events: `env_requested {names, note}` and `env_value_set {name, by: "app"|"mac"}` / `env_value_removed`: names only.
