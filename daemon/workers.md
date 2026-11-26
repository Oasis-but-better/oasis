# Workers

A worker is a vendor CLI running one task in its own git worktree. The daemon starts it, reads its stream through a vendor adapter, runs checks, opens the PR, and reports to the lead agent.

## Turned-off vendors

Only Claude Code and Antigravity are on (`ACTIVE_PROVIDERS` in `src/contract/common.ts`). Oasis targets the subscriptions in use and adds vendors back one at a time. Codex and Kimi keep their code, tests and contract names, but the daemon does not probe them, build their adapters or lead runtimes, or list them in `worker_clis` and `lead_catalog`. A task or lead set to a turned-off vendor fails with "<Vendor> is turned off in Oasis for now". The app offers only `Provider.active`. To turn a vendor back on, add it to both lists.

## Worker CLI status

`src/daemon/workerStatus.ts` reads each CLI's own status at start and every 15 minutes, and sends `worker_clis` to the app. Nothing is hard-coded: a plan shows only when the CLI reports one.

| CLI | Version | Sign-in and plan |
|---|---|---|
| Claude Code | `claude --version` | `claude auth status` (JSON): account type and `subscriptionType` |
| Codex | `codex --version` | `codex login status`; the plan is the `chatgpt_plan_type` claim decoded from `~/.codex/auth.json` (tokens are never sent or logged) |
| Antigravity | `agy --version` | `agy -p /usage --output-format json` succeeds; it reports no plan tier |
| Kimi CLI | `kimi --version` | ACP `initialize` then `session/new` in a temp folder (`acpSessionProbe`): a session = signed in, and its `models.availableModels` are the models; an error = signed out. No model runs. Kimi is not installed on the build Mac |

Plan limits without a running worker: Claude Code's session and weekly windows come from `claude -p /usage` (`src/workers/claudeUsage.ts`), run in a temp folder with the worker config folder; it prints text and runs no model. Antigravity's come from `agy -p /usage --output-format json`. Both are read every 10 minutes and on `refresh`.

## Accounts

Each worker CLI can run as its own instance with its own sign-in: setting `worker_homes` gives a config folder per CLI (`src/workers/homes.ts`). The daemon passes it to every run as `CLAUDE_CONFIG_DIR` (Claude Code) or `CODEX_HOME` (Codex); Codex plan limits are then read from that folder's `sessions/`. The status check runs with the same variable, so `worker_clis` shows the account a run would use: `email` (Claude Code's `claude auth status` reports it; Codex's id token claim), `plan`, and `config_dir`. To sign a folder in, run the CLI's own login with that variable set on the Mac (`CLAUDE_CONFIG_DIR=~/.claude-work claude auth login`). Antigravity has no such variable.

## Runtimes

A runtime is how Oasis talks to a CLI. `src/workers/runtime.ts` defines one interface for all live runtimes (`AgentRuntime` → `RuntimeSession`): open a session (cwd, env with the config folder, model, effort, permission mode, MCP servers, writable roots, a vendor session to resume), start a turn, steer, interrupt, answer a runtime request, close. Everything comes back as one stream of `RuntimeEvent`s (worker events, the vendor session id, requests, plan limits, turn end, closed). Nothing in it is worker-specific, so the lead can open a session the same way later. `RuntimeAdapter` makes a runtime a `WorkerRunAdapter` for the manager and applies the task's permission mode; `ChoiceAdapter` picks a runtime per task when it starts and keeps it.

| CLI | Runtime (default) | Fallback | How the choice is made |
|---|---|---|---|
| Claude Code | `sdk`: `@anthropic-ai/claude-agent-sdk` `query()` with streaming input (`claudeSdk.ts`), running the installed `claude` | `print`: `claude -p` (`claude.ts`) | `settings.update` `claude_runtime` |
| Codex | `app-server`: `codex app-server`, JSON-RPC over stdio (`codexAppServer.ts`) | `exec`: `codex exec --json` (`codex.ts`) | `codex --version` at daemon start: 0.147.0 or later uses app-server |
| Antigravity, Kimi CLI | `acp`: the general ACP driver (`acp.ts`) | none | The ACP table below; Kimi gets an adapter only when the binary is on PATH |

Kept from the `-p` and `exec` launches: the sandbox (Claude Code's sandbox settings with writes limited to the worktree and its git dir; Codex `workspace-write` with `sandbox_workspace_write.writable_roots`), the user's own settings, the per-account config folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), and the allowlisted environment.

- **Claude Agent SDK:** one `query()` per session; its prompt is an input queue. A steer is one more user message while the turn runs; Claude Code answers each message with its own `result`, so the turn ends when every message has one. The SDK's messages have the stream-json shape, so `ClaudeMapper` maps them unchanged. `canUseTool` becomes the runtime request; `interrupt()` ends the turn. Effort is the SDK's `effort`; MCP servers are `mcpServers`. Not run against the live CLI (the Claude account was at its weekly limit): tests drive a fake `query()` that replays the recorded `claude -p` stream.
- **Codex app-server (CLI 0.147.0, protocol v2):** `initialize` + `initialized`, `thread/start` {cwd, approvalPolicy, sandbox, model, config} or `thread/resume` {threadId}, `turn/start` {threadId, input, model, effort}, `turn/steer` {threadId, input, expectedTurnId}, `turn/interrupt` {threadId, turnId}. Notifications: `item/started`, `item/completed` (agentMessage, reasoning, commandExecution, fileChange, mcpToolCall), `thread/tokenUsage/updated`, `account/rateLimits/updated` (plan windows), `turn/completed` (completed, interrupted, failed with `codexErrorInfo`). Server requests: `item/commandExecution/requestApproval` (its `availableDecisions` decide the scopes; a recorded run offered accept, accept with an execpolicy amendment, and cancel, but not accept for session), `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`. A deny is `decline`: Codex gets no note. Messages carry no `jsonrpc` field. Recorded: `testing/fixtures/recorded/codex-appserver-approval.ndjson` (Free plan; steer and interrupt not recorded live, tested against the fake).

### The ACP table

`ACP_AGENTS` in `src/workers/acp.ts`. One entry per agent: binary, ACP arguments, mode id per permission mode, account label, sign-in hint, how models are listed.

| Agent | Command | Modes (`approval-required` / `auto-edits` / `auto` / `full`) | Models | Checked |
|---|---|---|---|---|
| Antigravity | `agy acp --add-dir <git dir>` | `default` / `accept-edits` / `auto` / `auto` (from `session/new`'s `availableModes`) | `agy models` | yes (agy 1.5.14–1.5.17) |
| Kimi CLI | `kimi acp` | none: the agent keeps its own mode | `session/new` | no: not installed. T3 Code notes Kimi 2.5.3/2.6.1 answer a failed turn with `end_turn` and no error (the real outcome is in the session's `wire.jsonl`); Oasis does not read that log yet |

Flow: `initialize`, `session/new` {cwd, mcpServers} or `session/load` (its replay of the old conversation is dropped: the log already has it), `session/set_mode` when the mode is listed and not current, `session/set_model` when a model is chosen, then `session/prompt` per turn. `session/cancel` interrupts. `session/request_permission` is the runtime request: approve once picks `allow_once`, session or always pick `allow_always`, deny picks `reject_once`. ACP has no message into a running turn, so `steer` is false.

Cursor is not on the table. T3 Code drives Cursor through `@cursor/sdk`, not ACP, and there is no evidence that `cursor-agent` speaks ACP (not installed here to check).

## Permission modes

Per task (`Task.permission`), from `plan.start` or `task.retry` (see [../docs/protocol.md](../docs/protocol.md), "Permission modes"). `RuntimeAdapter` applies it to each runtime request:

| Mode | Claude SDK | Codex app-server | ACP | Edits | Commands, tools |
|---|---|---|---|---|---|
| `approval-required` | `default` | `untrusted`, `workspace-write` | `default` | the user | the user |
| `auto-edits` | `acceptEdits` | `untrusted`, `workspace-write` | `accept-edits` | allowed | the user |
| `auto` (default) | `auto` | `never`, `workspace-write` | `auto` | the vendor decides | the vendor decides; what it still asks is refused and becomes `approval_needed` at the end |
| `full` | `bypassPermissions`, no sandbox | `never`, `danger-full-access` | `auto` | allowed | allowed |

"The user": the worker logs `approval_request`, the task gets `request` and status `waiting(title)`, and the phone gets a push. `task.approve` (once, session, always: what the request offers) or `task.deny` answers the vendor; the turn goes on in the same process. Auto mode never asks the phone. Questions (`AskUserQuestion`, `item/tool/requestUserInput`) are always refused with "decide yourself and say what you assumed". Claude Code offers once and session (Oasis writes no settings files for "always"); Codex offers always only with an execpolicy amendment; ACP maps always to `allow_always`. A mode change on `task.retry` reopens the session (resumed by id) at the next run.

`task.steer` puts text into the running turn (Claude SDK, Codex app-server); with no turn running, or on ACP, it is a note for the next run. `task.interrupt` ends the turn and sets the task `stopped`; the vendor session stays, so a note continues it.

## Capabilities

`src/workers/capabilities.ts` declares what Oasis can do with each runtime; the snapshot sends the set of the runtime a new task would use as `worker_capabilities`. The app shows a control only when its flag is true.

| Flag | Claude Code `sdk` | Claude Code `print` | Codex `app-server` | Codex `exec` | ACP (Antigravity, Kimi) |
|---|---|---|---|---|---|
| `resume` (same session, new message) | yes (`resume`) | yes (`--resume`) | yes (`thread/resume`) | yes (`exec resume`) | yes (`session/load`) |
| `sandbox` (writes limited to the worktree) | yes (sandbox settings) | yes (settings file) | yes (`workspace-write`) | yes | Antigravity yes (terminal sandbox); Kimi no |
| `reasoning_effort` (`worker_efforts`) | yes (`effort`) | no | yes (`turn/start` `effort`) | no | no |
| `model_choice` | yes | yes | yes | yes | yes (`session/set_model`) |
| `context_limit` | yes (`--autocompact`) | yes | yes (`model_auto_compact_token_limit`) | yes | no |
| `config_dir` (`worker_homes`) | yes | yes | yes | yes | no |
| `approvals` (`task.approve`, `task.deny`) | yes (`canUseTool`) | no | yes (server requests) | no | yes (`session/request_permission`) |
| `steer` (`task.steer` into a running turn) | yes | no | yes (`turn/steer`) | no | no |
| `interrupt` (`task.interrupt`) | yes | no | yes (`turn/interrupt`) | no | yes (`session/cancel`) |
| `mcp` (MCP servers for a session) | yes (`mcpServers`) | no | yes (`mcp_servers` config) | no | yes (`session/new` `mcpServers`) |

A CLI with no adapter on this Mac (Kimi not on PATH) sends all flags false and `runtime: "none"`.

## Task lifecycle

Statuses match the app (`ios/Sources/Model.swift`):

| Status | Enters when | Leaves when |
|---|---|---|
| `queued` | Start on a plan, or the provider's plan limit is near (app shows "Waiting for plan limit") | A worker slot and limit headroom are free |
| `running(plan│build│check│pr)` | The worker starts; the phase follows the stream and the daemon's own steps | Checks pass and the PR opens, or checks fail |
| `retrying(n)` | A check fails; the worker gets the output as its next message | Checks pass, or the third failure |
| `stuck(reason)` | 3 failed checks, or the worker ends without a result | The user retries or stops |
| `waiting(command)` | The worker reported a blocked command, or a live runtime asks (`Task.request` set) | The user allows once or denies (`approval.*`), or answers the request (`task.approve`, `task.deny`) |
| `waitingLimit(resume_at)` | The run ended with a usage-limit `provider_error`. `resume_at` is the reset the vendor named, else the earliest reset of a full window (99% or more) among the worker CLI's rows in the LimitBook (never the lead's own row), else 15 minutes on. A window that is not full never sets the time | At `resume_at` the task goes back in line (`queued`) and its vendor session resumes with "Your usage limit has reset. Continue…". Notes sent meanwhile wait for that run. Stop and Retry work as usual; a restart re-arms the timer, and for Claude Code and Codex the run resumes the same vendor session (its id is on the last `checkpoint` event; Antigravity starts a new session) |
| `prReady(PR)` | The PR is open and checks pass | Merge, close, or a change request |
| `changesRequested(PR)` | The user requests changes | The worker pushes again (back to `running`) |
| `merged(PR)` | The PR merges | Final |
| `stopped` | The user stops it, archives with "stop workers", or interrupts the turn (`task.interrupt`) | Final for a stop; after an interrupt, a note or steer continues the same vendor session |

## Starting a worker

- **Worktree:** `<oasisRoot>/<workspace>/.worktrees/task-<n>`, branch `task/<n>-<slug>` from the repo's default branch. `oasisRoot` defaults to `~/Oasis`.
- **Oasis note** (first lines of the brief, logged with it): "You are an Oasis agent", where the skills are (`~/.agents/skills`), and the task's playbook path (`Task.playbook`, from the plan task; default `feature`). See [playbooks.md](playbooks.md). The worker reads the playbook and any skills itself; no skill text is put in the prompt.
- **Brief** (written by the lead, stored as an event): goal, acceptance criteria, files likely touched, the check command, the evidence the PR needs, and what not to touch. The daemon appends standing rules (`WORKER_RULES` in `manager.ts`): run commands in the foreground and wait for them, finish every criterion before stopping, build and run UI work and retry a sandboxed simulator, Xcode or gh command with escalated permissions, leave pushing and the PR to Oasis, and end with a short summary of what it did and what it could not do.
- **Native setup:** a worker runs in the vendor's own harness with the user's own setup: hooks, skills, plugins, MCP servers and memory as in their terminal (Claude Code `--setting-sources user,project,local`; Codex reads its `config.toml` and `AGENTS.md`; Antigravity its own config). Oasis only adds: its sandbox settings, its MCP server where the run needs one, the brief, and the allowlisted environment. Flag settings win over the user's where they overlap.
- **Context limit per provider:** a setting in tokens, passed to the CLI at launch where it has one (for example 300K–400K for Claude Code and Codex). Antigravity has no such option.
- **Launch per vendor** (the fallback runtimes and Antigravity; see "Runtimes" for the live ones):

| Vendor | Command | Continue with a new message |
|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose --permission-mode auto --setting-sources user,project,local --settings <oasis sandbox settings>` | `--resume <session_id>` |
| Codex | `codex exec --json --sandbox workspace-write < /dev/null` | `codex exec resume <thread_id>` |
| Antigravity | `agy acp --add-dir <repo>/.git --add-dir <~/.agents/skills, resolved>` (Agent Client Protocol over stdio; the flag lets git work in a linked worktree, whose git data sits outside the cwd): `initialize`, `session/new {cwd}`, `session/set_mode {modeId: "auto"}`, then `session/prompt` | Another `session/prompt` on the same session, or `session/load` after a restart |

## Worker model

The user picks the model per CLI: a workspace default (`workspace.update` `worker_models`), and an optional override at `plan.start` or `task.retry`; the lead may pass `model` to `oasis.start_worker`. Order: the lead's `model`, then the plan's, then the workspace default, then the Mac default (`settings.update` `worker_models`, set per CLI in Settings, Workers), then no flag (the CLI's own default). The task stores what it ran with (`Task.model`). A handoff to another CLI drops the old model (ids belong to a CLI) and takes the new CLI's workspace default, else its Mac default. Ids are checked: one plain token, never starting with `-`.

| Vendor | How the model arrives | Models listed from |
|---|---|---|
| Claude Code | `--model <alias or id>` (also on `--resume`) | No list command: `opus`, `sonnet`, `haiku` |
| Codex | `-m <model>` (before the prompt, also on `exec resume`) | `~/.codex/models_cache.json` entries with `visibility: "list"`, plus `model` of `~/.codex/config.toml` as `current_model` |
| Antigravity | Not a flag of `agy acp`: ACP `session/set_model {sessionId, modelId}` after `session/new`/`session/load` (checked 2026-11-22; an unknown id fails with "Unknown model ID"). `session/new` also reports `models.availableModels` and `currentModelId` | `agy models` (`<id>\t<name>` lines) |

A retry that changes the model sets it before the next run: Claude Code and Codex read it on the next launch; Antigravity sends `session/set_model` again if the live session has another model (a reset to "Default" takes effect when the process restarts).

## How each vendor blocks a command

Probed on 2026-11-21 with one command that deletes a path and writes a file in the home folder, outside the worktree:

| Vendor | Result | How the adapter sees it |
|---|---|---|
| Claude Code, `--permission-mode auto` | **Allowed.** The file was written in the home folder | Nothing to see. Auto mode alone is not a boundary |
| Codex, `--sandbox workspace-write` | Refused by its command policy ("rm -f style commands are not permitted") before running | No `command_execution` item; the refusal is text inside an `agent_message` |
| Antigravity `-p`, default mode | Ran inside its terminal sandbox; the write failed with "Operation not permitted" | A `run_command` step with exit code 1 and a note about sandbox errors; `result.status` still `SUCCESS` |
| Antigravity ACP, Auto mode | Ran in the sandbox; no file was written, and no permission request came | `tool_call` then `tool_call_update` with `status: completed`; the output carries the failure |

What follows from this:

- **Claude Code needs its sandbox on.** The daemon passes a settings file that turns on Claude Code's sandbox and limits writes to the worktree. A blocked command then fails like Antigravity's. The result's `permission_denials` list also records refused tools; its exact shape is checked when the adapter is built.
- **Codex refusals are text.** The adapter matches the refusal message in `agent_message` items.
- **Antigravity runs over ACP, not `-p`.** In `-p` runs (CLI 1.2.15), the CLI checks the Auto mode flag before it signs in and fetches its flags, so it always sees the flag off: its log says "--mode auto is unavailable (rollout flag off)" about 0.8 s before "serving AICode FetchConfig flags". The interactive CLI and `agy acp` load the flags first. Over ACP, `session/new` lists `auto` among `availableModes` and `session/set_mode` accepts it.
- **ACP also helps the approval flow.** A command that needs the user arrives as `session/request_permission` with options such as allow once and reject, which map straight to the approval card. `usage_update` reports context used and size, and the prompt result carries token usage.
- **No vendor's "success" can be trusted alone.** Every adapter reads exit codes and denial text, not just the final status.

Claude Code and Codex now run on their own live protocols (the Agent SDK and app-server); stream-json and `exec --json` remain as fallbacks.

## What the adapters read

Checked on this Mac on 2026-11-21. Each adapter maps its vendor's stream to the worker event schema in [../docs/session-projection.md](../docs/session-projection.md) and keeps the raw stream as a file.

- **Claude Code:** assistant messages carry `usage` per model call (input, cache read, cache write by 5-minute and 1-hour, output). `rate_limit_event` carries both windows: `unifiedWindows.five_hour` and `.seven_day`, each with `utilization` (0–1) and `resetsAt` (Unix seconds), plus a `status` such as `allowed_warning`. `system/thinking_tokens` streams an estimate while it thinks. `result` holds the total cost and per-call usage. Thinking blocks arrive as `thinking` content.
- **Codex:** `item.*` events for messages and commands (with exit code and output); usage only on `turn.completed` (input, cached input, output, reasoning). Plan limits come from `rate_limits` in `~/.codex/sessions/.../rollout-*.jsonl`. Reasoning is encrypted only.
- **Antigravity:** ACP `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call` and `tool_call_update` (with `kind` such as `execute`), `usage_update`, `current_mode_update`. The `session/prompt` result has `stopReason` and usage (input, output, cached read and write, thought tokens). Quota comes from `agy -p "/usage" --output-format json`, which runs no model and costs nothing: `command.data.groups[]` (for example "Gemini Models", "Claude and GPT models"), each with `buckets[]` of `{id, window: weekly│5h, remaining_fraction, reset_time}`. `/credits` gives `remaining_credits`. The daemon runs `/usage` every 10 minutes, after each worker ends, and on the `refresh` command.
- **Failure detection:** Claude Code reported an expired login as `result: success` with an error text. Each adapter checks for auth and limit errors explicitly and maps them to `provider_error`.

## Checkpoints

After each run (`src/workers/checkpoint.ts`), the daemon keeps the worktree's whole state, uncommitted changes and new files included (ignored files are not), as a commit object on a hidden ref `refs/oasis/<machine>/<workspace>/task-<N>/run-<M>` (machine and workspace ids keep daemons and workspaces that share one repo apart): a temporary index (`GIT_INDEX_FILE`), `read-tree HEAD`, `add -A`, `write-tree`, `commit-tree -p HEAD`. The worktree's own index and branch are not touched, the commit is on no branch and the ref is never pushed. Each one is logged as a `checkpoint` event. It is best effort: a failure skips the checkpoint, never the run.

- `task.run_diff {task, run}` diffs a checkpoint against the run before it (the first run against the merge base with the default branch).
- `task.revert {task, run}` is refused while the task runs. It is also refused while the task is `queued`, and no run starts until the revert ends (a message sent meanwhile goes out after it). It saves the current state on `refs/oasis/<machine>/<workspace>/task-<N>/before-revert-<M>-<time>` (the time keeps a second revert from overwriting the first), moves the branch back to the commit HEAD was on then (`reset --hard`), removes untracked files (`clean -fd`; ignored files stay), and checks the checkpoint's tree out as uncommitted changes. If the checkout fails, the saved state is put back. It logs `reverted`, and the next run's message says so; the note is rebuilt from the log after a restart (a `reverted` event with no `checkpoint` after it). A task's refs are deleted when its PR merges; deleting a workspace deletes all its refs. PR updates push with `--force-with-lease`, so a reverted (or worker-rebased) branch can go out again.

## Checks and retries

- After the worker ends, the daemon runs the check command in the worktree: the plan task's own `check` when it has one, else the repo's.
- Task ids are global across workspaces (one `worker:<id>` session each). `oasis.start_worker`'s `task` is the task's number in the plan; Oasis picks the next free id and the result names it. A second start on the same branch in the workspace is refused.
- A branch that exists only on `origin` (continuing someone's PR) is checked out tracking it. When the branch already has an open PR, Oasis adopts it and edits it instead of opening another.
- The brief tells the worker to stay inside the worktree and repo, except to read `~/.agents/skills`. Antigravity has no read sandbox, so this is a rule only (a worker once read `~/.zsh_history`). Claude Code gets the skills folder as `additionalDirectories`; Antigravity gets `--add-dir <skills>` (its sandbox otherwise blocks it), and the brief forbids writing there.
- PR content: the worker writes `.oasis-pr/body.md` in its worktree and saves screenshots and recordings beside it, embedded as `![alt](./shot.png)` (`src/workers/prContent.ts`). `.oasis-pr/` (and `.worktrees/`, for folder workspaces) is in the repo's `info/exclude`, so it is never committed. On open, Oasis runs `gh pr create --body-file --attach <each referenced file>` from that folder; gh uploads each file and rewrites its reference. A footer `Opened by Oasis from task N.` is added. With no body.md, the body is the worker's summary plus the criteria. The brief numbers the criteria by position, dropping any leading number a plan wrote into a criterion (`numberCriteria`), and the worker lists each one in body.md as `- [x] N. …` (done and verified) or `- [ ] N. …` (not done). Each time the PR opens or updates, Oasis sets each criterion's `done` from those boxes (`criteriaTicks`); unnumbered items are ignored. A message to a worker whose task is PR ready, stuck or stopped sets the task back to running. Later passes push, and edit the body (`gh pr edit --body-file --attach`) only when body.md or its images changed since last sent (hash in `.oasis-pr/.sent`); otherwise a description the user edited on GitHub is kept. The output becomes a `check` event.
- On failure the worker is resumed with the failing output. After the third failure the task is `stuck`.
- A repo whose check command is "Not set" gets no check step; the lead asks the user to set one before the first task in that repo.

## Approvals

For live runtimes in `approval-required` and `auto-edits` modes the vendor asks before it acts (see "Permission modes"). In `auto` mode, and for the fallback runtimes, one design for every vendor:

1. A worker's command is blocked by its sandbox or command policy. The adapter sees the denial in the stream (see the table above).
2. If the worker gives up on it, the adapter emits `approval_needed` with the command and what was tried. The lead escalates it as `oasis.request_approval`.
3. **Allow once:** the daemon runs that one command itself in the worktree and resumes the worker with the output. No vendor permission setting changes. The card stays valid while the task waits on it and it is the task's latest `approval_needed`, read from the log, so a daemon restart does not void it; an answered card is refused.
4. **Deny with a note:** the note is the worker's next message.
5. Nothing becomes a standing rule.

## PRs

- The daemon pushes the branch and opens the PR with `gh`, as the user.
- There is no approve step. The user merges, closes, or requests changes. Line comments go out as one change request.
- **Merge:** the method defaults to the repo's GitHub setting and can be overridden per merge. After a merge, other open PRs in the same repo rebase automatically (a setting, on by default). A rebase conflict sends that task back to its worker.
- **Request changes with another provider** is a handoff: a new session on the same branch gets the brief, `git diff main...branch`, a summary of the old transcript, and the review note. It shows as "Session 2 · Codex" in the same transcript.
- **What the app gets on a PR:** `body` (the worker's `body.md`, without the footer), `base`, `url`, and one `evidence` event per embedded file, logged on the worker session when that description is sent. A screenshot's event carries a JPEG preview blob (at most 1200 px, made with `sips`); a recording carries only its caption. Each description's events share a `batch` (its hash), and `evidence.get` returns only the latest batch, with each preview inline as base64 `data`. PRs opened before this get `body` and evidence once at daemon start, from the worktree (`backfillPrContent`).
- **GitHub sync** (`src/github/sync.ts`): every minute, `gh pr view` on each open PR with a number. It records `checks` (passing, failing or pending, from the check rollup), `review` (GitHub's review decision) and `url`. A PR merged or closed on GitHub ends its task as from the app (merged or stopped) and appends `user_action` with `source: "github"` to the lead's log. Offline or signed-out rounds change nothing.
- **Repos tab reads** (`src/github/overview.ts`, protocol.md `repo.overview`, `repo.prs`, `pr.view`): read-only, for every PR on the repo, not only Oasis's. gh gives PRs (`gh pr list|view --json`, totals from one `gh api graphql` query); git in the repo's checkout gives status (`git status --porcelain=v2 --branch`), branches (`for-each-ref`, ahead/behind the default branch by `rev-list --left-right --count`) and commits (`git log` on `origin/<default>` when it exists). Nothing fetches, so a checkout behind origin shows in `status.behind` and `default_behind`. Results are cached 30 s (`fresh` or a `refresh` of kind `repos` skips it). A GitHub PR an Oasis task opened carries `oasis_pr` and `oasis_task`. Merge and close stay Oasis-PR only (`pr.merge` and `pr.close` take the Oasis PR id): other PRs are read-only in the app, with an Open on GitHub link.
- **Branch cleanup:** after a merge, with `delete_branch` on (the default), the daemon removes the task's worktree, deletes the local branch, and deletes the branch on GitHub (`gh api -X DELETE …/git/refs/heads/<branch>`). `pr.close` does the same only when the app passes `delete_branch: true`. Cleanup runs after the merge, so a failure never fails the command; the result lists what was kept.
- A workspace made from an empty folder has no remote, so its tasks end at a reviewed branch, not a PR (no `number`). `pr.merge` merges that branch into the local checkout's default branch (which must be checked out and clean; squash by default) and `pr.close` only marks it closed. Neither calls gh.

## Dev tools

Workers build and test what they change: Xcode, the iOS Simulator, `gh`, package managers, and a browser where the vendor has one. Checked on this Mac on 2026-11-25 through each runtime's real launch (`xcodebuild -version`, `xcrun simctl list` and `io booted screenshot`, a write to DerivedData, an HTTPS fetch of github.com, `gh auth status`).

- **Claude Code:** sandboxed. Oasis's sandbox settings add `excludedCommands` (`xcrun simctl *`, `xcodebuild *`, and read-only `gh` commands such as `gh pr view *`, `gh run list *`: they reach CoreSimulator, Xcode's services and the Keychain, which the sandbox blocks; never `gh auth`, which can print the token), writes to `~/Library/Developer/Xcode/DerivedData`, the SwiftPM caches, `~/.cache` and `~/.npm`, and `network.allowedDomains` for GitHub and the common package registries. The browser comes from the user's own setup (the Playwright plugin).
- **Codex:** `workspace-write` with `network_access` and the same write paths. `auto` uses approval policy `on-request`: a simulator or Xcode command that fails in the sandbox is retried with escalated permissions, and auto mode approves that only for a single `xcrun simctl`, `xcodebuild` or read-only `gh` command with nothing chained, piped or substituted (`isDevToolCommand`); anything else is declined as before. The worker rules tell every worker to retry that way. The browser and computer use come from the user's Codex setup.
- **Antigravity:** its own sandbox lets all of these through. `agy` has no browser tool unless the user adds a browser MCP server to it (`agy mcp add`).

## Plan limits and slots

- Limits are stored per provider account with the read time. A task queues when a window is at 95% or more.
- Limits are re-read after each worker ends, every 10 minutes, and on the app's `refresh` command (protocol.md). Claude Code has no free way to report its windows: they come only from `rate_limit_event` in a worker's stream (`claude --help` lists no usage option; a `/usage` slash command in print mode was not run, since it may cost a model call). A vendor lead's stream (agent-loop.md, "Vendor lead") writes the same row: it runs on the CLI's own account. Between workers, Claude Code windows can go stale; the app shows a window whose reset time has passed as waiting for a new reading. Each row carries `account`, the email the CLI was signed in to when it was read. When a CLI probe finds the CLI signed in to another email, rows from any other account (or with none) are removed (`plan_limit` `null`): a switch of sign-in never leaves the old plan's windows showing, or holding tasks in the queue. The next run on the new account writes fresh ones.
- At most 3 workers run at once on one Mac by default; the number is a setting. Extra tasks wait as `queued`.

## Environment: `oasis run` and the sandbox

- **Per-task token.** The daemon puts `OASIS_TASK_TOKEN` and `OASIS_PORT` in every worker's environment at launch. The token is scoped to the task's workspace and worktree and ends with the task. It lets the worker run `env.run` and nothing else.
- **`oasis run <profile>`.** The daemon, not the sandbox, starts the profile: allowlisted environment plus the profile's `needs`, cwd = the caller's worktree, output with vault values replaced by `[NAME]`. `oasis run` is in the Claude sandbox's `excludedCommands` (`DEV_SANDBOX`), so the call reaches the daemon socket. Services (`service: true`) report a ready line and URL, and stop with the task.
- **Sandbox reads.** The Claude sandbox adds `denyRead` for credential folders in the home directory and `**/.env*`, with `allowRead` for `**/.env.example` and `**/.oasis/.env.local` (config values, which the profile run writes there and the repo excludes through `.git/info/exclude`). Codex and Antigravity keep their own sandboxes.
- **Brief rule.** `WORKER_RULES` tells workers to use `oasis run <profile>` and never to ask for, print or write a value.
