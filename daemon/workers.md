# Workers

A worker is a vendor CLI running one task in its own git worktree. The daemon starts it, reads its stream through a vendor adapter, runs checks, opens the PR, and reports to the lead agent.

## Worker CLI status

`src/daemon/workerStatus.ts` reads each CLI's own status at start and every 15 minutes, and sends `worker_clis` to the app. Nothing is hard-coded: a plan shows only when the CLI reports one.

| CLI | Version | Sign-in and plan |
|---|---|---|
| Claude Code | `claude --version` | `claude auth status` (JSON): account type and `subscriptionType` |
| Codex | `codex --version` | `codex login status`; the plan is the `chatgpt_plan_type` claim decoded from `~/.codex/auth.json` (tokens are never sent or logged) |
| Antigravity | `agy --version` | `agy -p /usage --output-format json` succeeds; it reports no plan tier |

## Task lifecycle

Statuses match the app (`ios/Sources/Model.swift`):

| Status | Enters when | Leaves when |
|---|---|---|
| `queued` | Start on a plan, or the provider's plan limit is near (app shows "Waiting for plan limit") | A worker slot and limit headroom are free |
| `running(plan│build│check│pr)` | The worker starts; the phase follows the stream and the daemon's own steps | Checks pass and the PR opens, or checks fail |
| `retrying(n)` | A check fails; the worker gets the output as its next message | Checks pass, or the third failure |
| `stuck(reason)` | 3 failed checks, or the worker ends without a result | The user retries or stops |
| `waiting(command)` | The worker reported a blocked command | The user allows once or denies |
| `prReady(PR)` | The PR is open and checks pass | Merge, close, or a change request |
| `changesRequested(PR)` | The user requests changes | The worker pushes again (back to `running`) |
| `merged(PR)` | The PR merges | Final |
| `stopped` | The user stops it, or archives with "stop workers" | Final; the branch is kept |

## Starting a worker

- **Worktree:** `<oasisRoot>/<workspace>/.worktrees/task-<n>`, branch `task/<n>-<slug>` from the repo's default branch. `oasisRoot` defaults to `~/Oasis`.
- **Brief** (written by the lead, stored as an event): goal, acceptance criteria, files likely touched, the check command, the evidence the PR needs, and what not to touch. The daemon appends standing rules (`WORKER_RULES` in `manager.ts`): run commands in the foreground and wait for them, finish every criterion before stopping, leave pushing and the PR to Oasis, and end with a short summary of what it did and what it could not do.
- **Isolation:** workers load project settings only, never the user's own hooks, plugins or memory.
- **Context limit per provider:** a setting in tokens, passed to the CLI at launch where it has one (for example 300K–400K for Claude Code and Codex). Antigravity has no such option.
- **Launch per vendor:**

| Vendor | Command | Continue with a new message |
|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose --permission-mode auto --setting-sources project --settings <oasis sandbox settings>` | `--resume <session_id>` |
| Codex | `codex exec --json --sandbox workspace-write < /dev/null` | `codex exec resume <thread_id>` |
| Antigravity | `agy acp --add-dir <repo>/.git` (Agent Client Protocol over stdio; the flag lets git work in a linked worktree, whose git data sits outside the cwd): `initialize`, `session/new {cwd}`, `session/set_mode {modeId: "auto"}`, then `session/prompt` | Another `session/prompt` on the same session, or `session/load` after a restart |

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

ACP adapters for Claude Code and Codex exist as separate open-source projects. ACP could later replace the other two stream adapters as well; for now they read stream-json.

## What the adapters read

Checked on this Mac on 2026-11-21. Each adapter maps its vendor's stream to the worker event schema in [../docs/session-projection.md](../docs/session-projection.md) and keeps the raw stream as a file.

- **Claude Code:** assistant messages carry `usage` per model call (input, cache read, cache write by 5-minute and 1-hour, output). `rate_limit_event` carries both windows: `unifiedWindows.five_hour` and `.seven_day`, each with `utilization` (0–1) and `resetsAt` (Unix seconds), plus a `status` such as `allowed_warning`. `system/thinking_tokens` streams an estimate while it thinks. `result` holds the total cost and per-call usage. Thinking blocks arrive as `thinking` content.
- **Codex:** `item.*` events for messages and commands (with exit code and output); usage only on `turn.completed` (input, cached input, output, reasoning). Plan limits come from `rate_limits` in `~/.codex/sessions/.../rollout-*.jsonl`. Reasoning is encrypted only.
- **Antigravity:** ACP `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call` and `tool_call_update` (with `kind` such as `execute`), `usage_update`, `current_mode_update`. The `session/prompt` result has `stopReason` and usage (input, output, cached read and write, thought tokens). Quota comes from `agy -p "/usage" --output-format json`, which runs no model and costs nothing: `command.data.groups[]` (for example "Gemini Models", "Claude and GPT models"), each with `buckets[]` of `{id, window: weekly│5h, remaining_fraction, reset_time}`. `/credits` gives `remaining_credits`. The daemon runs `/usage` every 10 minutes, after each worker ends, and on the `refresh` command.
- **Failure detection:** Claude Code reported an expired login as `result: success` with an error text. Each adapter checks for auth and limit errors explicitly and maps them to `provider_error`.

## Checks and retries

- After the worker ends, the daemon runs the check command in the worktree: the plan task's own `check` when it has one, else the repo's.
- Task ids are global across workspaces (one `worker:<id>` session each). `oasis.start_worker`'s `task` is the task's number in the plan; Oasis picks the next free id and the result names it. A second start on the same branch in the workspace is refused.
- A branch that exists only on `origin` (continuing someone's PR) is checked out tracking it. When the branch already has an open PR, Oasis adopts it and edits it instead of opening another.
- The brief tells the worker to stay inside the worktree and repo. Antigravity has no read sandbox, so this is a rule only (a worker once read `~/.zsh_history`).
- PR content: the worker writes `.oasis-pr/body.md` in its worktree and saves screenshots and recordings beside it, embedded as `![alt](./shot.png)` (`src/workers/prContent.ts`). `.oasis-pr/` (and `.worktrees/`, for folder workspaces) is in the repo's `info/exclude`, so it is never committed. On open, Oasis runs `gh pr create --body-file --attach <each referenced file>` from that folder; gh uploads each file and rewrites its reference. A footer `Opened by Oasis from task N.` is added. With no body.md, the body is the worker's summary plus the criteria. The brief numbers the criteria by position, dropping any leading number a plan wrote into a criterion (`numberCriteria`), and the worker lists each one in body.md as `- [x] N. …` (done and verified) or `- [ ] N. …` (not done). Each time the PR opens or updates, Oasis sets each criterion's `done` from those boxes (`criteriaTicks`); unnumbered items are ignored. A message to a worker whose task is PR ready, stuck or stopped sets the task back to running. Later passes push, and edit the body (`gh pr edit --body-file --attach`) only when body.md or its images changed since last sent (hash in `.oasis-pr/.sent`); otherwise a description the user edited on GitHub is kept. The output becomes a `check` event.
- On failure the worker is resumed with the failing output. After the third failure the task is `stuck`.
- A repo whose check command is "Not set" gets no check step; the lead asks the user to set one before the first task in that repo.

## Approvals

One design for every vendor:

1. A worker's command is blocked by its sandbox or command policy. The adapter sees the denial in the stream (see the table above).
2. If the worker gives up on it, the adapter emits `approval_needed` with the command and what was tried. The lead escalates it as `oasis.request_approval`.
3. **Allow once:** the daemon runs that one command itself in the worktree and resumes the worker with the output. No vendor permission setting changes.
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

## Plan limits and slots

- Limits are stored per provider account with the read time. A task queues when a window is at 95% or more.
- Limits are re-read after each worker ends, every 10 minutes, and on the app's `refresh` command (protocol.md). Claude Code has no free way to report its windows: they come only from `rate_limit_event` in a worker's stream (`claude --help` lists no usage option; a `/usage` slash command in print mode was not run, since it may cost a model call). Between workers, Claude Code windows can go stale; the app shows a window whose reset time has passed as waiting for a new reading.
- At most 3 workers run at once on one Mac by default; the number is a setting. Extra tasks wait as `queued`.
