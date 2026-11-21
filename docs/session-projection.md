# Session projection

How the session log on mac-mini becomes what the app shows. These rules were written against mock data and will be revised once real sessions are recorded (see [../daemon/build-plan.md](../daemon/build-plan.md), "Expect to rework the chat and transcript"). The example log is [cadence-agent-session.jsonl](cadence-agent-session.jsonl): the live part of the Cadence run-through (14:02 to 14:35), 71 events for about 30 visible chat items.

## Two kinds of session

- **Agent session** (`agent:<workspace>`): Oasis owns this loop. It runs on a model API (`"runtime":"oasis"`, `"billing":"api"`), so its events have one format that Oasis defines. A plan limit on a worker's CLI subscription does not stop it.
- **Worker session** (`worker:<task>`): a vendor CLI (Claude Code, Codex, Antigravity) runs in a worktree. Each vendor writes its own format. An adapter in the daemon maps it to the worker events below, and the daemon also keeps the vendor's raw log.

## Agent events in the chat

| Event | Chat shows | Why |
|---|---|---|
| `user_message` | Your bubble | Your words |
| `turn_started`, `turn_ended` | Nothing; "Thinking" shows between them | Token counts go to the usage ring |
| `thinking` | Nothing | The model's private reasoning. Its fields are under "Thinking" below |
| `tool_call` + `tool_result`, read-only (`Read`, `Bash` grep, `gh pr diff`, `oasis.read_evidence`) | One collapsed tools row per turn | Shows the agent looked at something. Detail is one tap away |
| `assistant_text` | Agent text, streamed | The answer |
| `oasis.ask_user` | Ask card above the composer: 1 to 3 questions, one page each, with Back, Skip and Next; Send on the last page | Blocks the turn. Leaves the chat when you answer. Pushback on a plan is also an `ask_user` |
| `user_answer` | One answer bubble with every question and pick | Your words. Waits on the iPhone while the machine is away |
| `oasis.request_approval` | Approval card: the command, why auto mode blocked it, how many tries, "Deny with a note" and "Allow once" | A worker's blocked command, escalated by the agent. The worker shows "Waiting for you" until you answer |
| `oasis.propose_plan` | Plan card with Start | You decide |
| `oasis.start_worker` | Live worker card | Updates in place from the worker's events |
| `oasis.message_worker` | Action row "Messaged task N" | Changes a worker's brief, so it gets a row |
| `oasis.merge_pr` | Action row "Merged PR #N into main" | Changes main. Opens to show the call and result |
| `oasis.handoff` | Action row "Handed task N to Codex" | Changes who runs the branch |
| `oasis.propose_memory` | Memory card above the composer: the note as editable text, a one-line reason, Discard and Save to memory. Then a "Saved to memory" row that opens to the saved note, or a quiet "Memory not saved" row | Changes what the agent reads every session, so you decide and can edit the wording. Answered with `ask.answer` on the proposal's `input.id`: `answers: [{text}]` saves, `skipped: true` discards (see [protocol.md](protocol.md)) |
| `user_action` (from the app) | Centred status: "You merged PR #62", "You merged PR #62 with squash" for a non-default method, "You closed PR #62", "You added you/pebble-api", "You removed …" | Done by you, not the agent |
| `worker_report` | Nothing | Wakes the agent. The card shows the result |
| `compacted` | "Compacted after 1 h idle" (or "Compacted at 80% of context") row; opens to the summary as Markdown, capped at 240 pt | Runs when the context passes 80% of its limit, or after 1 hour idle while the cache is still warm, so the summary reuses the cached prefix. Rules in [../daemon/agent-loop.md](../daemon/agent-loop.md). The next message starts on the summary |
| `error` | Error row in the chat with the code and, for a limit, when it resets | The lead's model call failed after its retries; the turn stopped |
| Day boundary (derived) | Divider from the first message's time: today `2:02 PM`, yesterday `Yesterday 8:47 AM`, within 6 days `Thursday 8:47 AM`, older `3 Nov` | The time matters less as the day ages |

**Fields of two agent events the chat does not show directly:**

```
compacted   reason: idle | size | manual, idle_minutes, tokens_before, tokens_after, summary (Markdown)
context     tasks, prs, plan (id, version), plan_limits, pending (asks, approvals, memory proposals), pushback (gentle | balanced | firm; the level the request's system prompt used)
error       code, resets_at, message
```

`context` is appended before each model request; the chat never shows it. `oasis.ask_user` carries `questions` (1 to 3, each with `question`, `options`, optional `multi`); the example log's older single `question` form is read as one question.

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
- **The agent chat shows no thinking,** as in the table above.
- **The task transcript shows one row per `thinking` event:**
  - Text present: a collapsed "Thought for 4s" row that opens to the text, marked "Summary" when `visibility` is `summary`.
  - Tokens or time only: the same row, which does not open.
  - `none`: no row.
- **Nothing depends on thinking.** When a vendor starts sending text, only its adapter changes. When it stops, the row goes away.

## Worker approvals

Workers run in auto mode. Auto mode lets most commands through and blocks risky ones, such as installs outside the worktree. A blocked worker first tries other ways. When every way stays blocked, it reports `approval_needed` with the command and what it tried. The agent turns that into `oasis.request_approval`. Your answer goes back as `user_answer`: "Allow once" runs that one command; a deny note goes to the worker as its next instruction. Nothing becomes a standing rule.

## Worker events

Worker events update the worker card in the chat and fill the task transcript. The chat never shows a worker's tool calls one by one.

| Worker event | Worker card | Task transcript |
|---|---|---|
| `phase` | Phase bar + latest line | A step |
| `check` | Latest line; red when it fails | A step with the command output |
| `retry` | "Retrying (2)" tag | A step |
| `evidence` | Nothing | Evidence in the PR review |
| `pr_opened`, `pr_updated` | "Task N is ready" card | A step |
| `provider_error` | Error row in the chat | A step; the branch is kept |
| `approval_needed` | "Waiting for you" tag; the task page has "Allow once" and "Answer in chat" | A step with the blocked command |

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
error        code, resets_at
```

- **The same view for every vendor.** An `edit` from Claude Code and an `edit` from Codex show as the same row, with the file and +/− counts. Only the provider icon on the step differs.
- **Unknown tools still show.** A tool the adapter does not know maps to `kind: other` with the vendor's tool name and a text summary. Nothing is dropped.
- **The raw log is kept.** The task transcript has a "Raw log" view of the vendor's own file, for debugging an adapter.
- **A handoff starts a new session in the same transcript.** It shows as a divider, "Session 2 · Codex", with the brief, the diff and the summary passed over.
- **The adapter owns the version risk.** When a CLI changes its output format, only that vendor's adapter changes. Golden-file tests against recorded vendor logs catch the break.

All three vendors have a headless JSON stream: Claude Code `-p --output-format stream-json`, Codex `exec --json`, and Antigravity `agy -p --output-format stream-json`. The flags, events and gaps checked on 2026-11-21 are in [../daemon/README.md](../daemon/README.md), decision 6.
