# CONTEXT.md — daemon

Phase 0 foundation. Specs are the `.md` files here and `../docs/`. Run `../scripts/verify.sh --fast|--full` from the repo root.

| Path | What |
|---|---|
| `README.md`, `agent-loop.md`, `workers.md`, `playbooks.md`, `build-plan.md` | Specs: brief and decisions, lead agent, workers, playbooks and skills package, build plan |
| `oasis-skills/` | The Oasis skills package (playbooks.md): `INDEX.md` (generated), `playbooks/<id>/SKILL.md`, `skills/<name>/SKILL.md`; linked at `~/.oasis/skills` |
| `src/skills/skills.ts` | Reads the package, renders `INDEX.md`, `ensureSkillsLink`, `oasisNote` (the note every agent gets); `writeIndex.ts` is `npm run skills:index` |
| `package.json`, `package-lock.json` | Package `oasis-daemon`, ESM, Node >=25, exact-pinned deps |
| `tsconfig.json`, `tsconfig.build.json` | Strict typecheck (noEmit); build to `dist/` |
| `vitest.config.ts` | One fork, no file parallelism, no watch |
| `src/contract/common.ts` | Shared scalars: billing, providers, phases, task statuses |
| `src/contract/events.ts` | Every session-log event (agent, worker), `oasis.*` tool inputs, event type lists |
| `src/contract/entities.ts` | State entities for `snapshot` and `state` frames (provisional shapes) |
| `src/contract/commands.ts` | Every app command and args; `QUEUEABLE_COMMANDS` |
| `src/contract/frames.ts` | Client and server WebSocket frames |
| `src/contract/guards.ts` | Hand-written `parse*` validators returning `Result` |
| `src/contract/guards.test.ts` | Guards vs `../docs/cadence-agent-session.jsonl`, frames, queue set |
| `src/store/store.ts` | `Store`: SQLite (`node:sqlite`, WAL), events, entities, commands, tokens, usage, blobs, transactions |
| `src/store/schema.ts` | Ordered migrations |
| `src/store/redact.ts` | `redact`, `redactDeep`: secret values and shapes to `[redacted]` |
| `src/store/*.test.ts` | Store and redact tests (temp dir only) |
| `src/core/interfaces.ts` | `WorkerAdapter`, `LeadTool`, `CommandHandler` (async `prepare` outside the transaction, sync `apply` inside), `LimitReader`, `Clock`, `Bus` |
| `src/core/clock.ts`, `bus.ts` | `systemClock`, `fixedClock`; `createBus` |
| `src/testing/fakeProvider.ts` | pi-ai fake provider replaying recorded responses (wraps pi-ai `fauxProvider`) |
| `src/testing/fakeWorkerCli.mjs` | Fake vendor CLI replaying an NDJSON file |
| `src/testing/fakeAppServer.mjs` | Fake `codex app-server`: replays a recorded session (`--replay`) or scripted approval, steer, interrupt, failure |
| `src/testing/fixtures/` | One recording each: `lead-turn.json`, `worker-claude.ndjson` |
| `src/testing/fixtures/recorded/` | Real vendor streams, redacted: claude, codex, agy ACP, codex app-server with a command approval, codex rollout limits; `*.events.json` golden snapshots |
| `src/testing/testing.test.ts` | Tests for both fakes |
| `src/server/server.ts` | Stream B: `createServer` (ws, 127.0.0.1 plus the Tailscale IPv4 listener): pair, hello (token, or tokenless on the tailnet), snapshot, replay, live frames, command routing and id de-dup, read commands via `ReadCommandReader`, attachment upload |
| `src/server/pairing.ts` | 6-digit pair codes (in store, hashed, 5 min, one use), token issue/hash, `listDevices`, `revokeDevice` (for the CLI) |
| `src/server/snapshot.ts` | `buildSnapshot` from store state tables; `MachineInfo`, default settings and usage |
| `src/server/tailnet.ts` | `createTailnet(runner)`: `selfInfo`, `whois` (60 s cache), `peers` (probe :7878); injectable `Tailnet` interface |
| `src/server/tailnet.test.ts` | Tailnet module tests with a fake Runner and probe |
| `src/server/bonjour.ts`, `bonjour.test.ts` | `advertise`: `dns-sd -R _oasis._tcp` with the tailnet name in TXT, so the app can list Macs; retries until Tailscale is up |
| `src/server/server.test.ts` | Real-socket tests on an ephemeral port, incl. tailnet login with a fake `Tailnet` |
| `src/github/exec.ts` | `Runner` (injectable `gh`/`git` process runner), `execRunner`, `CommandError` |
| `src/github/git.ts` | Local git helpers: origin slug, default branch, worktrees, unpushed-work check |
| `src/github/gh.ts` | `GitHub` over `gh`: clone, create (private), PR open/update/merge/close/list/diff, repo default merge method; `parseDiff` |
| `src/github/rebase.ts` | `autoRebase`: rebase open task branches in their worktrees after a merge; optional `onConflict` callback |
| `src/github/handlers.ts` | `createPrHandlers`: `pr.merge`, `pr.close`, `pr.diff`; `SETTINGS_ID` |
| `src/github/overview.ts` | `RepoReader`: read-only `repo.overview`, `repo.prs`, `pr.view`, `repo.graph`, `repo.commit` for the Repos tab (gh + git, 30 s cache) |
| `src/github/overview.test.ts` | Tests for `RepoReader` (real temp git, fake gh) |
| `src/github/testkit.ts` | Test only: bare remote, fake `gh`, store harness, `exec` (prepare then apply) |
| `src/github/github.test.ts` | Stream F tests for the GitHub layer and PR handlers |
| `src/workspace/manager.ts` | `WorkspaceManager`: folders under the root, clone, create, inspect folder, unpushed-work check |
| `src/workspace/handlers.ts` | `createWorkspaceHandlers`: `workspace.create/update/archive/restore/delete`, `repo.add/remove`; `WorkerControl` hook |
| `src/workspace/files.ts` | `FileReader`: `fs.list` (entries with git state) and `fs.read` (1 MiB chunks), confined to the workspace folder; tests in `files.test.ts` (also `repo.graph`, `repo.commit`) |
| `src/workspace/workspace.test.ts` | Stream F tests for workspace handlers (real temp git repos) |
| `src/agent/lead.ts` | `LeadAgent`: turn loop, steer/follow-up, pause/resume, crash recovery, compaction triggers, usage rows |
| `src/agent/vendorLead.ts`, `vendorLead.test.ts` | `VendorLead` (a `LeadAgent`): the lead on a worker CLI's runtime and sign-in; input from the log, vendor events as lead events, read-only request policy, resume by `vendor_session` |
| `src/agent/mcp.ts`, `mcpBridge.ts` | `LeadMcpHost`: Unix-socket MCP server for the lead's `oasis.*` and `browser_*` tools; the stdio bridge a vendor starts |
| `src/agent/attachments.ts` | Attachment limits, classify (image, text, file), saved copy under `<workspace>/.oasis/attachments`, `.oasis/` git exclude, user-message rendering |
| `src/agent/request.ts`, `view.ts` | Request builder (model input from the log only) and the compaction-aware log view |
| `src/agent/prompt.ts` | System prompt layers, pushback levels, per-workspace prompt snapshot |
| `src/agent/compaction.ts` | Two-tier compaction: settings (`compactSettings`), prune and summary rules, idle rule, prompts |
| `src/agent/decisions.ts` | Decision log derived from `decision` / `decision_updated` events; request lines, worker-brief block |
| `src/agent/history.ts` | `oasis.search_history`: search of the whole session log with snippets |
| `src/agent/tiers.test.ts` | Tests for prune, rolling summary, decisions and history search |
| `src/agent/pricing.ts`, `balance.ts` | DeepSeek peak/off-peak pricing, usage records, balance poller |
| `src/agent/errors.ts` | Failure code and reset time for the `error` event |
| `src/agent/retry.ts`, `recorder.ts`, `tokens.ts` | Provider retry wrapper, session recorder (to `src/testing/fixtures/recorded/`), token estimate |
| `src/agent/*.test.ts` | Vitest with the fake provider |
| `src/cli/main.ts` | Stream A: `oasis` bin (`runCli`, arg parsing, real terminal context). `usage` and `browser` are stubs |
| `src/cli/paths.ts`, `context.ts`, `runner.ts` | Paths rooted at `OASIS_HOME` (data) and `OASIS_USER_HOME` (`~`); `CliContext` and `Io`; `Runner` for every external program |
| `src/cli/checks.ts`, `keychain.ts`, `onboarding.ts` | Setup: tool checks, Keychain keys via `security -i` (never printed), the 5-step terminal onboarding |
| `src/cli/daemonctl.ts` | `runDaemon` (store + `createServer`), start (detached or via launchd), stop, restart, status |
| `src/cli/tailnetStep.ts` | Setup step: Tailscale installed and running, this Mac's tailnet name (CLI and TUI setup) |
| `src/cli/launchd.ts` | LaunchAgent plist writer, `autostartOn` / `autostartOff` |
| `src/cli/slots.ts`, `update.ts` | Two-slot layout (`app/slots/a|b`, `current` symlink, `state.json`); `oasis update` stage, verify, swap, rollback |
| `src/cli/env.ts`, `env.test.ts` | `oasis env list|set|remove|approve` (value from a hidden prompt or stdin, never argv) and `oasis run <profile>` (task token from `OASIS_TASK_TOKEN`, streamed output); fake-link tests |
| `src/env/manifest.ts` | Parse and validate `.oasis/env.yml` (`yaml`), hashes bound to command text and var declarations, union across repo folders (the source of truth) |
| `src/env/redact.ts`, `guard.ts` | `valueForms`/`makeRedactor`/`makeStreamRedactor` (`[NAME]` for raw, per-line, JSON-escaped, base64 at 3 offsets, base64url, URL, hex; stream carry-over); paste guard `looksLikeSecret`, `looksProduction` |
| `src/env/service.ts`, `handlers.ts` | `EnvService` (state, vault status, approvals in `env_approvals`) and the `env.list/set/remove/approve/check` handlers; `env.set` never logs the value |
| `src/env/tokens.ts`, `run.ts`, `host.ts` | Per-task tokens; `ProfileRunner` (profiles and setup from the union, services, `.oasis/.env.local`, setup markers in the data dir); `env.run` host for the server |
| `src/env/env.test.ts`, `env.e2e.test.ts` | Manifest, hashes, redaction, guard, tokens; end to end over a socket with a fake process |
| `src/core/refusal.ts` | `CommandRefused`: a failed command that returns a structured result (`looks_like_secret`, `needs_confirm`) |
| `src/daemon/vault.ts` | `Vault` interface and the in-memory vault; the encrypted vault replaces it |
| `src/cli/logs.ts`, `pair.ts` | `oasis logs` JSONL from the events table; `oasis pair` code, `--list`, `--revoke` |
| `src/cli/cli.test.ts` | CLI tests with a fake Runner and temp dirs only |
| `src/tui/run.tsx`, `App.tsx` | Ink TUI entry (`oasis` with no args, `oasis setup`): `runTui`, App shell, Home menu, workspace picker |
| `src/tui/Setup.tsx`, `LeadSetup.tsx`, `leadChoice.ts` | 6-step setup; lead provider/model/API key/live check/compaction; `saveLead`, `saveKey`, `liveCheck` |
| `src/tui/Settings.tsx`, `Workspaces.tsx`, `TasksLogs.tsx`, `Chat.tsx` | Screens; Chat answers ask/approval/memory/plan cards by keyboard |
| `src/tui/client.ts`, `localPair.ts`, `chatView.ts`, `format.ts`, `admin.ts` | WebSocket client + frame reducer, auto-pair (`~/.oasis/tui-token`, 0600), chat view model, text formatters, device rows |
| `src/tui/registry.ts`, `services.ts`, `ui.tsx` | Provider/model rows, filter, compaction default; injected Services; TextField/Pick widgets |
| `src/tui/*.test.ts(x)` | Fake registry, no network, no real Keychain (`ink-testing-library`) |
| `../install.sh` | From a clone: check Node, `npm ci`, build, write the `~/.local/bin/oasis` shim |
| `src/dictation/pool.ts` | Stream G: `KeyPool` (round-robin Groq keys, 429 cool-down from `retryAfterSeconds`), `GroqError`; port of `groq-voice/src/pool.js` |
| `src/dictation/session.ts` | Stream G: `DictationSession` (PCM in, `draft` about every 1.5 s on latest 10 s, `final` on stop, `error` frame on failure, self-stop at 2:00, Groq Whisper with vocabulary prompt); injectable fetch and clock |
| `src/dictation/wav.ts` | `encodeWav`: 16 kHz mono 16-bit WAV header around PCM |
| `src/dictation/index.ts` | Stream G exports |
| `src/dictation/*.test.ts` | Stream G tests: pool rotation and cool-down, draft cadence, final, WAV header (fake fetch and clock, no network) |
| `src/tools/index.ts` | Stream D: `createLeadTools` builds the `LeadTool[]` registry for `LeadAgent`; `closeTurn` closes the workspace's browser tab |
| `src/tools/util.ts`, `scope.ts` | Input checks, result builders; `scopedPath` (real-path check inside workspace repos, symlinks followed) |
| `src/tools/repo.ts` | `Read`, `Glob`, `Grep` (pure Node, repo-scoped) |
| `src/tools/bash.ts` | Read-only `Bash`: own argv parser, no shell, per-program allowlist (git, gh pr, ls, cat, wc, head, tail, rg), injectable `ArgvRunner` |
| `src/tools/oasis.ts`, `workerService.ts` | `oasis.*` tools; `WorkerService` is the interface stream E implements; `merge_pr` and `set_check` run F's handlers |
| `src/tools/web.ts` | `web_search` (SearXNG JSON), `web_fetch` (Readability to Markdown, private IPs blocked, per-hop redirect check) |
| `src/tools/browser.ts` | `browser_*` tools over an injectable `BrowserLauncher`; `playwrightLauncher` for the dedicated Chrome for Testing (untested live) |
| `src/tools/testkit.ts`, `*.test.ts` | Test only: workspace store kit; repo, bash, oasis, web, browser tests (no network, no browser) |
| `src/workers/manager.ts` | Stream E: `WorkerManager`: task state machine, worktree per task, 3-slot scheduler, checks with retries, PR open/update, approvals, handoff |
| `src/workers/handlers.ts` | `createWorkerHandlers`: `approval.allow/deny`, `task.note/retry/stop/revert`, `pr.request_changes`, live-runtime `task.approve/deny/steer/interrupt` |
| `src/workers/runtime.ts` | One live-runtime interface (`AgentRuntime`, `RuntimeSession`, `RuntimeEvent`); `RuntimeAdapter` (runtime → `WorkerRunAdapter`, permission-mode policy); `ChoiceAdapter` (runtime per task) |
| `src/workers/claudeSdk.ts` | `ClaudeSdkRuntime`: Claude Agent SDK `query()` with streaming input (steer, interrupt, `canUseTool`, sandbox settings) |
| `src/workers/codexAppServer.ts` | `CodexAppServerRuntime`, `AppServerMapper`, `detectAppServer` (version check), `codexPolicy` |
| `src/workers/acp.ts` | General ACP driver: `ACP_AGENTS` table (Antigravity, Kimi), `AcpRuntime`, `AcpMapper`, `acpModels` |
| `src/workers/jsonrpc.ts` | `RpcClient`: JSON-RPC lines over a child's stdio (server requests, notifications, raw log) |
| `src/workers/claude.ts` `codex.ts` `antigravity.ts` | Fallback adapters and line mappers (Claude `-p` stream-json + sandbox settings; Codex exec + rollout limits); Antigravity = ACP runtime + `/usage` quota |
| `src/workers/claudeUsage.ts` | Claude Code plan limits from `claude -p /usage` (no model call): session `5h` and `weekly` windows with reset times |
| `src/workers/streamAdapter.ts` `process.ts` `channel.ts` `util.ts` `types.ts` | Shared adapter base, injectable process runner, event queue, raw log (redacted), types |
| `src/workers/scheduler.ts` `worktree.ts` | Slot and plan-limit picking (`LimitBook`); worktree and commit helpers |
| `src/workers/checkpoint.ts` | Hidden per-run refs `refs/oasis/task-N/run-M` (uncommitted work included), run diff, revert with a before-revert ref |
| `src/workers/homes.ts` | `worker_homes`: per-CLI config folder env (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) |
| `src/workers/capabilities.ts` | Capability sets per runtime (`CLAUDE_SDK_CAPS`, `CODEX_APP_SERVER_CAPS`, `acpCaps`, …), `workerCapabilities(adapters)` for the snapshot, `CONFIG_DIR_PROVIDERS` |
| `src/workers/service.ts` | `createWorkerService`: D's `WorkerService` (start, message, stop, handoff, runCheck, listTasks, readTask, readEvidence) over `WorkerManager` |
| `src/workers/process.test.ts` | Process-group kill, SIGKILL escalation, env allowlist tests |
| `src/workers/index.ts` | Re-exports of the stream |
| `src/workers/*.test.ts`, `fakeAcpAgent.mjs` | Golden, mapper, adapter, runtime (`runtime.test.ts`: app-server, ACP, Claude SDK fakes), scheduler and manager tests; fake ACP agent (`--permission`, `--hang`, `--log`) |
| `src/daemon/daemon.ts` | Composition root `startDaemon(opts)`: store, Bus (each log line once), workspace/GitHub/worker managers, lead per `agent_provider` (pi loop, or `VendorLead` on a worker CLI id, with one `LeadMcpHost`), lead catalog with vendor entries and the new-install default, lead tools, every handler, reader, dictation host, server; wakes the lead from Bus events; recovery on start |
| `src/daemon/handlers.ts` | `chat.send`, `ask.answer`, `plan.start`, `session.compact`, `settings.update`, `apikey.set/remove`; `provider.*` stubs (ack error); `forwardEvents` (log lines onto the Bus, `workspace.create` ack `{workspace}`); `createReader` for `pr.diff`, `task.transcript`, `evidence.get` |
| `src/daemon/toolStatus.ts`, `stats.ts` | `probeTools`: git, gh, xcodebuild (simulator count), Tailscale for the snapshot `tools`; `weekStats`: Profile's last-7-days counts from the session log |
| `src/daemon/profile.test.ts` | Tests for tools, week stats, usage cache split, prompt name |
| `src/daemon/githubLogin.ts` | `gh api user` login for the snapshot (1 h cache) |
| `src/daemon/keys.ts`, `provider.ts`, `usage.ts` | `KeySource` (Keychain, in-memory for tests); lead model per provider (pi-ai catalog); snapshot `usage` from usage rows |
| `src/daemon/keepAwake.ts`, `keepAwake.test.ts` | `KeepAwake`: holds `caffeinate -i -w <pid>` per `keep_awake` / `keep_awake_on_battery` (`pmset -g batt` every 60 s, 2 min grace after work); injected spawner, runner and clock |
| `src/daemon/readiness.ts`, `readiness.test.ts` | `runReadiness`: sleep, autorestart, Tailscale, Keychain credential, autostart checks with hints; `powerWarnings` for `oasis setup` |
| `src/daemon/vault.ts`, `vault.test.ts` | `Vault` (`openVault`, `createMemoryVault`): `vault.enc` AES-256-GCM, atomic fsynced 0600 writes; key from `oasis-vault release`, else Keychain fallback item, else memory; `keys.ts` adds `vaultKeySource` (scope `oasis`) and `migrateLegacyKeys` |
| `vault/oasis-vault.swift`, `vault/build.sh` | Swift helper: master key in a Keychain item trusting only itself; `release` only to the daemon pid, node path and start argv recorded in `~/.oasis/vault.json`; `build.sh <identity-sha1> <out>` builds and codesigns |
| `src/cli/vaultSetup.ts`, `vaultSetup.test.ts` | `installVault`: find the codesigning identity, build, `init`, write `vault.json`; used by `oasis setup` and `oasis update` |
| `src/daemon/credentials.ts`, `credentials.test.ts` | pi-ai `CredentialStore` over the Keychain: API keys only: a raw key as api_key; a leftover OAuth marker reads as nothing, writing an OAuth credential throws, `delete` still cleans old chunks; `apiKeyOnly` hides the marker from `getApiKey` |
| `src/daemon/daemon.test.ts` | End to end over a real socket: pair, hello, workspace, chat deltas, plan, fake worker |
