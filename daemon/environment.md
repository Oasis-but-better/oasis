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

- Names: `[A-Z_][A-Z0-9_]*`. A workspace's environment is the union of its repos' manifests; the same name in two repos is one value, and the first repo's declaration (kind, tier) wins.
- **Source of truth: the union, read from each repo's main checkout** (the repo's folder in the workspace, the user's own checkout), never from a task worktree. What a worker can change (its worktree) never decides which names exist, which are config, which profile or setup runs, or which values a command gets. A manifest a worker edits counts only once its PR is merged into the repo folder.
- `setup` and every profile `run` are shown to the user before they first run, and again after any change. The approval hash covers the command text, the service settings, and the declaration (name, kind, tier) of every value it gets: flipping a secret to config, or a tier, needs a new approval. An unapproved command does not run.

## Vault and `oasis-vault`

- `oasis-vault` is a small Swift program in `daemon/vault/`, built by `oasis setup` and `oasis update`, codesigned with the user's Apple Development identity (`security find-identity -p codesigning`; the setting `vault_identity` picks one when there are several), installed at `~/.oasis/bin/oasis-vault`.
- It owns one Keychain item (service `dev.oasis.vault`, account `master`, 32 random bytes) whose access list trusts only itself. Any other reader, including `security find-generic-password`, makes macOS show a prompt naming that program.
- It gives the master key only to the running daemon: its parent's pid must equal the pid in `~/.oasis/daemon.pid`, and a process must hold that file's exclusive lock (the daemon takes a `flock` on it at start and keeps it for its whole life); the parent's executable must be the node binary recorded at setup, and the parent's arguments must be exactly the daemon's start command (no extra node flags). The parent's environment must not set `OASIS_HOME`, `OASIS_USER_HOME`, `NODE_OPTIONS`, `NODE_PATH` or any `DYLD_*` and `HOME` must be the passwd home, and the parent must itself have `daemon.pid` open (same inode), not merely find it locked (so `OASIS_HOME=/tmp/x` or `HOME=/tmp/x node <entry> start --foreground` with the recorded argv is refused). It logs each release and each refusal to `~/.oasis/logs/vault.log`.
- **Once per daemon process.** The helper records the pid and start time (`kinfo_proc.p_starttime`) of each process it releases to, in a second Keychain item (account `released`) with the same self-only access list, and refuses a second release to the same pid and start time. The daemon asks first thing at start, before it starts any child process, and keeps the key in memory; so a later child of the daemon that execs `oasis-vault` (it passes the parent-pid check) is refused. `vault.enc` holds `{workspace → {name → {value, set_at, tier}}}` plus the `oasis` scope for Oasis's own keys (Groq, the lead's API key), which move here from the Keychain items in `credentials.ts` on first start (the old items are deleted only after the file is re-opened from disk and decrypted with the value in it; the file and its folder are fsynced on every write).
- Without a signing identity, setup says so and falls back to the Keychain item trusting `/usr/bin/security` (today's protection), and readiness shows a warn.
- **Limit, stated plainly:** approval binds the command text, not the code it runs. `npm test` runs whatever test code the worker wrote, so a worker could send a value the profile needs out through transformed output (reversed, chunked, encrypted) that no scrubber can recognise. The mitigation is what values reach workers at all: profiles should need only test- and dev-tier values; a profile or setup that needs a `tier: production` var runs only for the user (a task token is refused), never for a worker or the lead.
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

- `oasis run <profile> [--repo <id>]` is a thin client. It finds the daemon socket and sends `env.run` with the task token from `OASIS_TASK_TOKEN` (set by Oasis in every worker and vendor-lead environment; scoped to one workspace and worktree; a task connection may send only `env.run`, which runs approved profiles). Without the variable it works from the user's own terminal on the user's device token. When `OASIS_TASK_TOKEN` is present but empty, `oasis run` fails: it never falls back to the device token or local pairing.
- **Token lifecycle:** minted at each worker launch (and for the vendor lead's session), held in memory only, revoked whenever the run ends (`prReady`, `stuck`, `waitingLimit`, `merged`, `stopped`) or the lead's session ends. Revoking stops the token's service profiles. A resumed run gets a fresh token; a daemon restart ends them all.
- The profile comes from the union (above). A worker runs only its own repo's profiles, in its own worktree; `--repo` naming another repo is refused. A lead or the user runs in the repo's folder (the user: in the folder they stand in, when it is a checkout of that repo). A profile or setup that needs a `tier: production` var is refused for a task token.
- The daemon starts the profile's command itself: env = the allowlisted environment plus the profile's `needs` (setup: the names its repo declares), outside the worker's sandbox and process tree.
- Output streams back to the caller with every secret value replaced by `[NAME]`. Forms: raw; each line of a multi-line value (8+ characters; structure lines such as PEM armor and plain JSON fields are skipped); JSON-escaped; base64 (padded, unpadded, and the inner characters at each of the 3 byte offsets inside a longer base64 stream) and the same in base64url; URL-encoded; hex (both cases). The scrubber works on the stream, not per line: it holds back the last (longest form − 1) characters until more output or the end, so a value split across chunks or lines is still caught. The same forms cover raw logs (`RawLog`) and the store (events, results, blobs), where the label is `[redacted]`.
- Only secret values are scrubbed: a name the union declares `kind: config` (`http://localhost:8000`) stays readable everywhere; a name no manifest declares counts as a secret. A secret must be at least 8 characters (`env.set` refuses a shorter one with a clear message; a config value may be any length), so ordinary words are never scrubbed.
- `oasis run --setup` runs once per worktree and setup hash. The done marker lives in the daemon's data folder (`<data>/env-setup/`, keyed by worktree and hash), never in the worktree, so a worker cannot forge or clear it.
- `service: true` profiles keep running under the daemon, one per worktree and profile, stopped when the token is revoked or with `oasis run --stop <profile>`; the command returns the ready line and any `http://localhost:<port>` it printed.
- Config values are also written to `.oasis/.env.local` in the worktree (gitignored by Oasis's own exclude file), so ordinary tools work: only the repo's names that the union marks `kind: config`. Secrets never touch the worktree.
- Sandboxes: Claude Code's `excludedCommands` and Codex's `isDevToolCommand` add `oasis run *`. Workers' rules gain one line: use `oasis run <profile>` for anything that needs environment values; never look for the values.

## Read blocks and paste guard

- Claude Code's sandbox settings add `filesystem.denyRead` for `~/.zshrc`, `~/.zprofile`, `~/.bashrc`, `~/.bash_profile`, `~/.zsh_history`, `~/.bash_history`, `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.gemini/**/mcp_config.json`, `~/.codex/auth.json`, `~/.oasis`, and `**/.env*` except `.env.example`. Codex and Antigravity have no read blocks; the manifest flow keeps secrets out of files instead.
- Paste guard: user text containing a known secret shape (`sk-`, `sk_live_`, `sk_test_`, `ghp_`, `github_pat_`, `xox[bp]-`, `AKIA[0-9A-Z]{16}`, `AIza[0-9A-Za-z_-]{35}`, a JWT, or any current secret vault value) is stopped before it reaches the lead, a worker or the log. It covers `chat.send` and its text attachments (`text/*`, JSON, any UTF-8 file), every `ask.answer` text (plan and manifest edits too), `task.note`, `task.steer`, `task.retry`, `approval.deny` and `task.deny` notes, `pr.request_changes` (note and line comments) and `decision.update` notes. The app gets `{error: "looks_like_secret", name_hint}` and offers to store it in the vault instead.

## Gemini CLI

Dropped. Antigravity covers Google. The provider id `gemini` leaves `WORKER_PROVIDERS`, the ACP table, probes, docs and the app; a stored `gemini` setting or task row is ignored on load.

## Contract (protocol.md)

- Commands: `env.list {workspace}` → `{vars, profiles, setup}` status only; `env.set {workspace, name, value}` (a secret under 8 characters is refused); `env.remove {workspace, name}`; `env.approve {workspace, repo, kind: profile|setup, name?, hash}`; `env.check {workspace}`.
- State: entity `env` (id = workspace) `{vars: [{name, kind, purpose, repo, required, tier, status, set_at?}], profiles: [{repo, name, approved, last?: {ok, at}}], setup: [{repo, approved}]}`.
- Events: `env_requested {names, note}` and `env_value_set {name, by: "app"|"mac"}` / `env_value_removed`: names only.
