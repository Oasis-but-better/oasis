# Workers

A worker is a vendor CLI running one task in its own git worktree. The daemon starts it, reads its stream through a vendor adapter, runs checks, opens the PR, and reports to the lead agent.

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
- **Brief** (written by the lead, stored as an event): goal, acceptance criteria, files likely touched, the repo's check command, and what not to touch. The worker ends with a short summary of what it did and what it could not do.
- **Isolation:** workers load project settings only, never the user's own hooks, plugins or memory.
- **Context limit per provider:** a setting in tokens, passed to the CLI at launch where it has one (for example 300K–400K for Claude Code and Codex). Antigravity has no such option.
- **Launch per vendor:**

| Vendor | Command | Continue with a new message |
|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose --permission-mode auto --setting-sources project --settings <oasis sandbox settings>` | `--resume <session_id>` |
| Codex | `codex exec --json --sandbox workspace-write < /dev/null` | `codex exec resume <thread_id>` |
| Antigravity | `agy acp` (Agent Client Protocol over stdio): `initialize`, `session/new {cwd}`, `session/set_mode {modeId: "auto"}`, then `session/prompt` | Another `session/prompt` on the same session, or `session/load` after a restart |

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
- **Antigravity:** ACP `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call` and `tool_call_update` (with `kind` such as `execute`), `usage_update`, `current_mode_update`. The `session/prompt` result has `stopReason` and usage (input, output, cached read and write, thought tokens). Quota comes from `agy -p "/usage" --output-format json`, which runs no model and costs nothing: `command.data.groups[]` (for example "Gemini Models", "Claude and GPT models"), each with `buckets[]` of `{id, window: weekly│5h, remaining_fraction, reset_time}`. `/credits` gives `remaining_credits`. The daemon runs `/usage` every 10 minutes and after each worker ends.
- **Failure detection:** Claude Code reported an expired login as `result: success` with an error text. Each adapter checks for auth and limit errors explicitly and maps them to `provider_error`.

## Checks and retries

- After the worker ends, the daemon runs the repo's check command in the worktree. The output becomes a `check` event.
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
- A workspace made from an empty folder has no remote, so its tasks end at a reviewed branch, not a PR.

## Plan limits and slots

- Limits are stored per provider account with the read time. A task queues when a window is at 95% or more.
- At most 3 workers run at once on one Mac by default; the number is a setting. Extra tasks wait as `queued`.
