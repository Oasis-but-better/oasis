# Session projection

How the session log on the Mac becomes what the app shows. These rules were written against mock data and will be revised once real sessions are recorded (see [../daemon/build-plan.md](../daemon/build-plan.md), "Expect to rework the chat and transcript"). The example log is [cadence-agent-session.jsonl](cadence-agent-session.jsonl): the live part of the Cadence run-through (14:02 to 14:35), 71 events for about 30 visible chat items.

## Two kinds of session

- **Agent session** (`agent:<workspace>`): Oasis owns this loop. It runs on a model API (`"runtime":"oasis"`, `"billing":"api"`), so its events have one format that Oasis defines. A plan limit on a worker's CLI subscription does not stop it.
- **Worker session** (`worker:<task>`): a vendor CLI (Claude Code, Codex, Antigravity) runs in a worktree. Each vendor writes its own format. An adapter in the daemon maps it to the worker events below, and the daemon also keeps the vendor's raw log.

## Agent events in the chat

| Event | Chat shows | Why |
|---|---|---|
| `user_message` | Your bubble. Its `attachments` show above it: a photo as a thumbnail, any other file as a chip with its name. An upload still running shows a progress ring on its tile; a message may have only attachments | Your words. The iPhone that sent the files knows their names and thumbnails; another device shows a plain "Attachment" chip |
| `turn_started`, `turn_ended` | Nothing; "Thinking" shows between them | Token counts go to the usage ring. `turn_started.runtime` is `oasis` (Oasis's own loop) or a worker CLI id (a vendor lead); a vendor lead's `turn_ended` (and a resuming `turn_started`) carry `vendor_session` |
| `thinking` | One collapsed "Thought process" row (none when the run has no text: hidden thinking), held until the next thing the agent says or does (or the end of the turn), so reads keep folding into one tools row. Opens to the whole text | The model's reasoning, one tap away. Its fields are under "Thinking" below |
| `tool_call` + `tool_result`, read-only (`Read`, `Bash`, `Grep`, `oasis.read_task`, `oasis.list_prs`, `oasis.read_evidence`) | Back-to-back calls fold into one tools row. A lone call is its own step: verb in sans, target in mono ("Ran `gh pr view 8`", "Read task 1"). Several read as a summary ("Ran 3 commands · read task 1") that opens to each call. Each call opens to its result: the event's `output` (the first 1,200 characters), else the preview's outcome ("5 matches in 1 files"). A failed call carries a "Failed" tag | Shows what the agent looked at and what came back, without a wall of output |
| `assistant_text` | Agent text, streamed | The answer |
| `oasis.ask_user` | Ask card above the composer: 1 to 3 questions, one page each, with Back, Skip and Next; Send on the last page | Blocks the turn. Leaves the chat when you answer. Pushback on a plan is also an `ask_user` |
| `user_answer` | One answer bubble with every question and pick | Your words. Waits on the iPhone while the machine is away |
| `oasis.request_approval` | Approval card: the command, why auto mode blocked it, how many tries, "Deny with a note" and "Allow once" | A worker's blocked command, escalated by the agent. The worker shows "Waiting for you" until you answer |
| `oasis.propose_plan` | Plan card with Start. A failed call (bad arguments) becomes an action row "Plan proposal failed" that opens to the error | You decide |
| `oasis.start_worker` | Live worker card | Updates in place from the worker's events. `input.task` is the plan's task number (`input.model`, when set, is the worker model); the card takes the global task id from the result preview ("Task 9 (plan task 1) queued…"). A failed call becomes an action row "Could not start the worker" |
| `oasis.message_worker` | Action row "Messaged task N"; opens to what the worker was told (`brief_add`, then each `criteria_add`) | Changes a worker's brief, so it gets a row |
| `oasis.run_check` | Action row titled by the verdict: "Check passed on task N", "Check failed on task N" or "No check run on task N"; opens to the output | The result is what matters |
| `oasis.merge_pr` | Action row "Merged PR #N" | Changes main. Opens to the result |
| `oasis.handoff` | Action row "Handed task N to Codex" | Changes who runs the branch |
| `oasis.propose_memory` | Memory card above the composer: the note as editable text, a one-line reason, Discard and Save to memory. Then a "Saved to memory" row that opens to the saved note, or a quiet "Memory not saved" row | Changes what the agent reads every session, so you decide and can edit the wording. Answered with `ask.answer` on the proposal's `input.id`: `answers: [{text}]` saves, `skipped: true` discards (see [protocol.md](protocol.md)) |
| `user_action` (from the app) | Centred status: "You merged PR #62", "You merged PR #62 with squash" for a non-default method, "You closed PR #62", "You added you/pebble-api", "You removed …" | Done by you, not the agent |
| `worker_report` | A centred "Update from task N" row where the next turn starts | Says why the agent woke. The card shows the result |
| `compacted` | "Compacted after 50 min idle" (or "Compacted at 80% of context") row; opens to the summary as Markdown, capped at 240 pt | Runs when the context passes 80% of its limit, or after 50 minutes idle when the context is over `compact_idle_min_tokens` (default 60K): while the cache is still warm, so the summary reuses the cached prefix, or with `compact_idle_mode: on_return` just before the next message's request. Rules in [../daemon/agent-loop.md](../daemon/agent-loop.md). The next message starts on the summary |
| `compacted` with `reason: "prune"` | Quiet centred row "Pruned old output of N tool results (A to B tokens)"; no summary card | Tier 1: no model call. The old results are stubs from then on |
| `decision` | Quiet centred row "Decision recorded: <title>"; the Decisions page lists it. The `oasis.record_decision` call itself leaves no row | The agent logs something you settled. Fields below |
| `decision_updated` | Nothing in the chat; the Decisions page shows the new status | Your retire or restore, with its note |
| `error` | Error row in the chat with the code and, for a limit, when it resets. With `resume_at`: "Waiting for the limit · resumes 3:00 PM"; with `fallback_model` too: "Limit reached · using <model> until 3:00 PM" | The lead's model call failed after its retries; the turn stopped. A limit with a known reset runs the turn again at `resume_at` (or at once on `lead_fallback_model`); see [../daemon/agent-loop.md](../daemon/agent-loop.md), "Failures" |
| Day boundary (derived) | Divider from the first message's time: today `2:02 PM`, yesterday `Yesterday 8:47 AM`, within 6 days `Thursday 8:47 AM`, older `3 Nov` | The time matters less as the day ages |

**Fields of two agent events the chat does not show directly:**

```
compacted   reason: idle | size | manual | prune, idle_minutes, tokens_before, tokens_after, summary (Markdown; empty for a prune), keep_from_seq (first event kept verbatim), prune_before_seq + pruned_results + pruned_thinking (prune), summary_model
decision    id (d1, d2…), workspace, title, decision, why, rejected (strings), source_seq (the user message it came from; the app quotes that message as the source)
decision_updated   id, status (active | retired), note, source (ios | tui)
context     tasks, prs, plan (id, version), plan_limits, pending (asks, approvals, memory proposals), pushback (gentle | balanced | firm; the level the request's system prompt used)
error       code, resets_at, message, resume_at (the turn runs again then), fallback_model (provider/model used until then)
```

`context` is appended before each model request; the chat never shows it. `oasis.ask_user` carries `questions` (1 to 3, each with `question`, `options`, optional `multi`); the example log's older single `question` form is read as one question.

**PR numbers:** rows the app writes (status rows, action titles, tool targets) name a PR by its GitHub number ("#8"), looked up when the row draws, never by Oasis's PR id.

**The rule:** a call that only reads collapses into the turn's tools row. A call that changes state (main, a branch, a brief, a provider) gets its own row with the call and its result. A call that needs you takes the composer.

## Thinking

Providers give different amounts of reasoning, and it can change between versions. Some send full text, many send only a summary, some send an encrypted copy, and some send only a token count. One `thinking` event covers every case, in agent and worker sessions alike:

```
thinking   visibility: full | summary | hidden | none
           text         present for full and summary
           tokens       when the provider reports them
           duration_ms  when known
           replay       id of a file holding the provider's signed or encrypted copy
```

- **Replay is exact.** The `replay` file holds whatever the provider needs back on the next request (a signature, encrypted content, a reasoning field). The daemon sends it unchanged. It is never shown. This keeps the model's input rebuildable from the log when the provider hides its reasoning.
- **The agent chat shows one "Thought process" row per run of thinking,** as in the table above. While the lead works, its live line reads "Thinking".
- **The task transcript shows thinking as a "Thought process" row, except between two commands of one group,** where it goes inside the group under the command before it (see "Worker transcript rows"):
  - Text present: a collapsed "Thought process" row that opens to the text, marked "Summary" when `visibility` is `summary`.
  - Tokens or time only (hidden thinking): no row; it has nothing to open.
  - `none`: no row.
  - While a run of thinking has not ended, the live line at the bottom reads "Thinking".
- **Nothing depends on thinking.** When a vendor starts sending text, only its adapter changes. When it stops, the row goes away.

## Worker approvals

Workers run in auto mode unless the task has another permission mode (see [protocol.md](protocol.md), "Permission modes"). Auto mode lets most commands through and blocks risky ones, such as installs outside the worktree. A blocked worker first tries other ways. When every way stays blocked, it reports `approval_needed` with the command and what it tried. The agent turns that into `oasis.request_approval`. Your answer goes back as `user_answer`: "Allow once" runs that one command; a deny note goes to the worker as its next instruction. Nothing becomes a standing rule.

In `approval-required` and `auto-edits` modes a live runtime asks before it acts: the worker logs `approval_request` and the task's `request` holds it. The task page and the inbox show an approval card with Allow once, Allow for this session or Always where `scopes` offers them, and Deny with a note. The answer goes as `task.approve` or `task.deny` and is logged as `approval_answer`. In `full` and for edits in `auto-edits`, the daemon allows by itself and logs `approval_answer` with `source: "policy"`.

## Worker events

Worker events update the worker card in the chat and fill the task transcript. The chat never shows a worker's tool calls one by one.

| Worker event | Worker card | Task transcript |
|---|---|---|
| `phase` | Phase bar + latest line | A divider |
| `check` | Latest line; red when it fails | A step with the command output |
| `retry` | "Retrying (2)" tag | A step |
| `evidence` | Nothing | Evidence in the PR review |
| `pr_opened`, `pr_updated` | "Task N is ready" card | A step |
| `provider_error` | Error row in the chat | A step; the branch is kept |
| `checkpoint` | Nothing | Nothing in the stream; the task page lists each run with its diff and a Revert action |
| `reverted` | Nothing | A centred row "Reverted to run N" |
| `approval_needed` | "Waiting for you" tag; the task page has "Allow once" and "Answer in chat" | A step with the blocked command |
| `approval_request` | "Waiting for you" tag | A step with what the worker asks (`kind`, `title`, `reason`); the approval card while the task's `request` holds it |
| `approval_answer` | Nothing | A centred row: "Allowed once", "Allowed for the session", "Always allowed" or "Denied", with "(auto)" when `source` is `policy` |
| `interrupted` | Nothing | A centred row "Stopped by you" |
| `message` with `steer: true` | Nothing | A "Note to the worker" bubble marked "sent while running" |

## Worker transcript rows

The transcript shows only what the log holds. It invents no narration and no session id.

- **The brief:** a card with the task title, the criteria and the check, showing the first three lines with "Show all N". Inline `code` renders in mono. The worker's first `message role=user` (the brief with Oasis's worker rules) gets no row of its own.
- **`phase`:** a divider labelled with the phase ("WRITING CODE"), not a step. Back-to-back phase rows keep only the last, except a run marker.
- **Run markers:** the daemon logs `phase` with summary "Worker started" when a run begins and "Worker resumed" when a stopped session runs again (a note, an answer, a lead resume). The app shows them in the accent colour with a restart icon and counts them: "Run 3 · resumed 2 times · started 04:45".
- **Steps:** verb in sans, target in mono. A failed step keeps its colours and carries a "Failed" tag.
- **Later `message role=user`:** a "Note to the worker" bubble. These come from the lead's `oasis.message_worker` or from you.
- **`message role=assistant`:** the worker's words, as Markdown prose.
- **Grouping, as the vendor CLIs do:** back-to-back `bash` calls fold into one "Ran N commands" step. Back-to-back `read` and `search` calls fold into "Explored N files". The step opens to each command with its first output lines, and shows "· N failed" when any failed. A lone call keeps its own title ("Ran git status").
- **Work groups:** three or more back-to-back thoughts and steps fold into one row, as the Claude app does: "Ran 14 commands · explored 9 files · 6 thoughts", with "· N failed" when any failed. Closed, it names the last step. The live tail stays open. Prose, notes, checks, PR steps, errors and run markers never fold. The task page uses the same groups and shows the last ten items with "Show N earlier".
- **Worker status:** the task page and transcript show one status card from the task's status and the `ts` of its newest log line of any type (thinking and usage count): "Working" with dots; "No activity for N min" after 3 minutes with no line while running (a long command or a stall); "Queued"; "Waiting for you"; "Waiting for the usage limit · resumes 3:00 PM" (`waitingLimit`); "Not running" with the reason; "Finished". It names the last step and its age.
- **Paths:** shown relative to the worktree.
- **Antigravity output:** the "Created At", "Completed At", "Command exited with code 0" and "Command output:" lines are dropped.

## Worker transcripts across vendors

Each vendor CLI writes a different log. The app does not read those logs. The daemon's adapter for each vendor maps them to one worker event schema:

```
message      role, text
thinking     visibility, text, tokens, duration_ms, replay (see "Thinking")
tool_call    kind: read | edit | bash | search | web | other, target, vendor_tool
tool_result  ok, summary, output (truncated, full copy in spill)
check        command, ok, summary, output
phase        plan | build | check | pr
usage        tokens_in, tokens_out, limit_state
checkpoint   run, ref (refs/oasis/<machine>/<workspace>/task-N/run-M), commit, parent, session? (the vendor session id; logged by the daemon after each run)
reverted     run, ref, saved, source (logged by the daemon on task.revert)
error        code, resets_at
approval_request   request, kind: command | edit | permission | tool, title, reason, scopes (a live runtime asks the user)
approval_answer    request, decision: approve | deny, scope, note, source (user | policy)
interrupted        source (task.interrupt ended the turn)
```

- **The same view for every vendor.** An `edit` from Claude Code and an `edit` from Codex show as the same row, with the file and +/− counts. Only the provider icon on the step differs.
- **Unknown tools still show.** A tool the adapter does not know maps to `kind: other` with the vendor's tool name and a text summary. Nothing is dropped.
- **The raw log is kept.** The task transcript has a "Raw log" view of the vendor's own file, for debugging an adapter.
- **A handoff starts a new session in the same transcript.** It shows as a divider, "Session 2 · Codex", with the brief, the diff and the summary passed over.
- **The adapter owns the version risk.** When a CLI changes its output format, only that vendor's adapter changes. Golden-file tests against recorded vendor logs catch the break.

All three vendors have a headless JSON stream: Claude Code `-p --output-format stream-json`, Codex `exec --json`, and Antigravity `agy -p --output-format stream-json`. The flags, events and gaps checked on 2026-11-21 are in [../daemon/README.md](../daemon/README.md), decision 6.

## Environment events

```
env_requested      names, note (agent session: the lead asked the user to fill these values; the app shows an "Environment needed" card)
env_value_set      name, by (app | mac)  (a value was stored; never the value)
env_value_removed  name
```
