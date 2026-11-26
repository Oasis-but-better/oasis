# Lead agent loop

The workspace agent (`agent:<workspace>`) is the one agent Oasis owns. Workers are vendor CLIs that change often; this loop does not. It is an orchestrator, not a coding agent: it reads, plans, asks, delegates, reviews and merges. It never edits code.

The lead runs either on Oasis's own loop (pi-agent-core over a model API key, below) or on a worker CLI's own runtime and sign-in ("Vendor lead"). Both write the same session log.


## Building blocks

| Piece | Choice |
|---|---|
| Provider calls | `@earendil-works/pi-ai` (MIT). One API over many providers; streams text, thinking and tool calls; reports usage and cost per response |
| Loop | `@earendil-works/pi-agent-core` (MIT, same repo), as an exact pinned dependency; MIT lets us fork it whenever we need a change. Tool-call loop with hooks: `transformContext` (compaction, state injection), `beforeToolCall` (gating), `steer` / `followUp` (messages that arrive mid-turn), `finishTurn` |
| Persistence | Ours. Every message, tool call, result and usage record is an event in SQLite before the next step runs |
| First model | DeepSeek official API, `deepseek-flash` (DeepSeek-V4.1-Flash): 1M-token window, 384K max output. Per million tokens at peak: $0.30 cache miss, $0.006 cache hit, $1.20 output. Off-peak is half price. Peak is 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday (DeepSeek pricing page, 2026-11-21) |

## One turn

1. A trigger arrives: `user_message`, `user_answer`, `worker_report`, or a `user_action` the agent should know about.
2. The daemon builds the request **only from the log and the database**:
   - the system prompt (fixed per workspace, so the provider caches it),
   - the latest `compacted` summary, then the events from its `keep_from_seq` on (a prune hides old tool results and thinking in them),
   - a `context` event with live state (below), appended last.
3. pi-agent-core streams the reply through pi-ai. Each part is written as an event as it arrives: `thinking`, `assistant_text`, `tool_call`.
4. Tools run; each result is logged as `tool_result`. The loop calls the model again.
5. The turn ends when the model stops calling tools, or at the turn cap. `turn_ended` records usage and cost.

**Pausing tools.** `oasis.ask_user`, `oasis.request_approval`, `oasis.propose_plan` and `oasis.propose_memory` end the turn with the call open (`turn_paused`). The answer arrives later as a command; it becomes the tool's result and a new turn starts. A pause can last days, because nothing waits in memory.

**Messages during a turn.** A new `user_message` while a turn runs is queued with `steer`, so the model sees it at the next tool boundary, not after the turn.

**Crash safety.** On restart the daemon rebuilds each session from the log. A turn cut off mid-stream is closed with a `turn_ended` marked `interrupted`, and the next trigger starts clean. A tool that changes state (merge, start worker) writes its intent event first and checks the real state on restart before running again.

**Limits per turn.** At most 40 tool calls and 10 minutes per turn. At the cap the agent gets one last request asking it to report where it stands.

## Vendor lead

A worker CLI can run the lead on the user's own plan, so the lead needs no API billing: Claude Code (Agent SDK), Codex (app-server, when the installed CLI has it) or an ACP agent (Antigravity, and Kimi when on PATH). The workspace's `agent_provider` is then the CLI's id (`claude-code`, …) and `agent_model` the CLI's model id, or `default` for no flag. Code: `src/agent/vendorLead.ts`, `mcp.ts`, `mcpBridge.ts`.

- **Same runtime as the workers.** The lead opens an `AgentRuntime` session (`src/workers/runtime.ts`) in the workspace folder, with `permission: "approval-required"` and `readOnly` (Claude Code: edit tools off and every command through `canUseTool`; Codex: `read-only` sandbox). Each request the vendor raises is answered by Oasis, never the phone: reads and Oasis's tools are allowed, edits and wider access refused, a command allowed once only when it passes the read-only `Bash` allowlist, the vendor's own question tool refused with a pointer to `ask_user`.
- **Read-only commands.** A vendor lead's shell command is approved only when every part of it passes the read-only allowlist (`src/tools/bash.ts` `checkChain`): `git log/diff/show/status/branch/worktree list` (also as `git -C <repo>`), `gh pr view/diff/list/checks/status`, `ls`, `cat`, `wc`, `head`, `tail`, `rg`, `echo`, chained with `&&` or `;`; no pipes, redirects or `$`. Paths stay inside the workspace folder. Oasis's own `Bash` tool runs one command without a shell and takes no chains.
- **No silent end after a refusal.** A vendor hears only "denied", never Oasis's reason, and often ends its turn without a word. When a turn ends with refusals and no reply after them, Oasis starts the vendor once more in the same turn with `[Oasis] Oasis refused …` plus the reasons, logged as a `context` input; the vendor carries on or replies.
- **Tools over MCP.** One Unix socket per daemon, `<data dir>/lead-mcp.sock` (owner-only). Each session gets an `oasis` stdio MCP server: `node mcpBridge.js <socket> <key>`, which relays lines to the daemon; the key names the workspace's session. It lists the `oasis.*` tools without the prefix (`ask_user`, `start_worker`, `merge_pr` gated by `lead_can_merge`, …) and the `browser_*` tools. Calls run the same `LeadTool`s as the pi loop. Reading the repos and the web is the vendor's own (Read, Grep, Glob, read-only shell, its web tools).
- **One message per turn, from the log.** Before each turn (and each mid-turn steer, where the runtime takes one), the daemon appends a `context` event and sends one text: on a new vendor session the system prompt (core, pushback, workspace layers) plus a vendor note; then every input since the previous `context` (user messages with attachments as text, answers, results logged after a pause, user actions, worker reports); then the live state. `context.vendor_input` is a blob of that exact text, so what the vendor saw is in the log.
- **Events.** The vendor's stream maps to the lead's own events: `assistant_text`, `thinking` (the vendor's signed copy is not kept), `tool_call` / `tool_result` for its own tools (tool = the vendor's name, `input` a one-line target), and Oasis's tools logged by the MCP server under their `oasis.*` names. `turn_started.runtime` is the CLI id; `turn_ended` has the token counts from the vendor's usage and `vendor_session`. Usage rows are `billing: subscription`; plan windows from the stream go to the CLI's limit row.
- **Pauses across days.** A pausing tool writes `turn_paused` and returns "end your turn now" to the vendor; further Oasis calls that turn are refused. The answer is logged as the tool's result (as for the pi loop) and starts a new turn that resumes the vendor session by the id on the last `turn_ended` of that CLI, also after a restart. The new message carries `[Result of ask_user <id>]` and the answer.
- **Limits and failures.** A failed turn gets the same `error` event and limit parking as the pi loop; the reset comes from the CLI's own plan windows. With `lead_fallback_model` set, a parked turn runs on Oasis's own loop from the same log.
- **No Oasis compaction.** The vendor compacts its own session: prune, summary, idle compaction and "Compact now" do nothing for a vendor lead. `oasis.search_history` still searches the whole log.
- **Default.** A new install (no `agent_provider` in settings) gets Claude Code when it is signed in, else the first ready CLI (Codex, Antigravity, Kimi), else the first ready pi-ai provider. The daemon writes the choice once. Switching provider later starts a new vendor session; its first message carries the latest compaction summary when there is one.

## Attachments

A `user_message` carries attachment ids and never the bytes. `chat.send` checks them first: at most 10 per message, each uploaded and at most 20 MB (see [../docs/protocol.md](../docs/protocol.md), "Attachments"). The request builder reloads each upload from `<data dir>/attachments/<id>` (and its `.json` for name and type), so the model's input stays a function of the log and stored files. What the lead sees, by content:

| Attachment | In the user message | Saved copy |
|---|---|---|
| UTF-8 text, at most 100 KB | `[Attached file: name]` and the text in a fenced block | None |
| Image (JPEG, PNG, WebP, GIF), model takes images (`input` has `image` in pi-ai's catalog entry) | An image block plus `[Attached image N: name (type, size), saved at <path>]` | Yes |
| Image, model does not take images | `[Attached image: name (type, size), saved at <path>]` | Yes |
| Larger text or any other file | `[Attached file: name (type, size), saved at <path>]` | Yes |
| Upload no longer on the Mac | `[Attachment <id> is no longer available.]` | None |

The saved copy is `<workspace folder>/.oasis/attachments/<id>-<safe name>`. `.oasis/` holds its own `.gitignore` (`*`) and, when the folder is a repo, an `info/exclude` line, so it never shows in git. Oasis writes the copy when `chat.send` commits and again at request time if it is missing. A worker cannot see the lead's message, so the core prompt tells the lead to put the path in the worker's brief. An image block counts as about 1,500 tokens in the context estimate.

## Tools

The rule from the contract holds: read-only calls collapse into the turn's tools row; calls that change state get their own row; calls that need the user take the composer.

| Group | Tools | Notes |
|---|---|---|
| Read the repos | `Read`, `Glob`, `Grep`, `Bash` (read-only allowlist: `echo`, `git log/diff/show/status/branch/worktree list`, `gh pr view/diff/list/checks/status`, `ls`, `cat`, `wc`, `head`, `tail`, `rg`) | No writes, no installs, no network beyond `gh` |
| Read Oasis state | `oasis.list_tasks`, `oasis.read_task` (status, activity, worker transcript summary), `oasis.read_evidence`, `oasis.list_prs` | |
| Need the user | `oasis.ask_user` (1–3 questions), `oasis.propose_plan` (new plan or new version), `oasis.request_approval` | Pause the turn |
| Change state | `oasis.start_worker` (only from a started plan; `task` is the plan's task number, Oasis returns the global task id), `oasis.message_worker`, `oasis.stop_worker`, `oasis.handoff`, `oasis.run_check`, `oasis.merge_pr` | Each gets an action row. `merge_pr` works only when the user turned on `lead_can_merge` (off by default, since a merge to main may deploy); otherwise the lead tells the user the PR is ready |
| Web | `web_search` (SearXNG on the Mac, no per-call cost), `web_fetch` (page to Markdown with Mozilla Readability), `browser_*` (navigate, snapshot, click, type, screenshot) | Read-only; collapse into the tools row |
| History and decisions | `oasis.search_history` (read-only), `oasis.read_decision` (read-only), `oasis.record_decision` | `record_decision` gets a quiet "Decision recorded: <title>" row |
| Environment | `oasis.env_status` (read-only: variable status, profile approval and last result, never a value), `oasis.env_propose` (the repo's `.oasis/env.yml` as YAML text; the user approves or edits it, then a worker task commits it), `oasis.env_request` (names the values the user must fill; an "Environment needed" card) | The two `env_*` calls pause the turn. The lead never asks for a value in chat |
| Workspace | `oasis.set_check` (proposes a repo's check command through `ask_user` when it is "Not set"), `oasis.propose_memory` (memory card, below) | Pauses the turn; then a "Saved to memory" row |

## Web and browser

- **Search:** SearXNG on localhost only. `oasis setup` uses its official Docker image when Docker or OrbStack is present, otherwise a Python venv under `~/.oasis`.
- **Fetch:** plain HTTP plus Mozilla Readability to Markdown. If the page needs JavaScript or a sign-in, the tool falls back to the browser.
- **Browser:** Playwright (Apache-2.0) driving a **dedicated Chrome install**, separate from the user's own Chrome, **headful**, with its own persistent profile.
  - `oasis setup` installs Chrome for Testing into `~/.oasis/browser/chrome` (through Playwright, with `PLAYWRIGHT_BROWSERS_PATH`). The profile is `~/.oasis/browser/profile`. Neither touches the user's Chrome, its profile or its sign-ins.
  - `oasis update` keeps that Chrome on the version the pinned Playwright expects.
  - A real window passes sign-in checks better than headless mode, and sign-ins stay between runs. Some sites, Google sign-in in particular, may still refuse an automated browser; those need a test during the build.
  - The daemon runs as a launchd agent in your logged-in macOS session, so it can open windows on the Mac Mini even with no monitor attached.
  - **Signing in:** `oasis browser` opens the profile's window. You sign in to each site once (news sites, LinkedIn, GitHub) over macOS Screen Sharing through Tailscale. The agent then uses those sessions.
  - The page reaches the model as Playwright's accessibility snapshot in text, with screenshots on request. Our own small tools, no extra model calls.
  - The agent never types passwords and never solves CAPTCHAs. When a site needs either, the tool returns "needs you" and the agent asks you to finish it in the window.
  - One tab per workspace turn, closed when the turn ends. Workers do not share this profile.
  - Site terms still apply. LinkedIn, for example, forbids automated scraping and may restrict an account that does it. Read pages slowly and in small numbers.

## System prompt

Three layers, most stable first, so the provider's prefix cache covers as much as possible:

1. **Core** (same for every workspace): the role, the tool rules above, how to write a worker brief (with a playbook per plan task), when to ask and when to act, the Oasis note (skills in `~/.oasis/skills`, the lead's rules in `skills/lead/SKILL.md`; see [playbooks.md](playbooks.md)), and the pushback level. The lead's Read, Glob, Grep and read-only commands may read `~/.oasis/skills` as well as the repos; `~/.oasis/skills` is the only home path a command may name.
2. **Workspace** (changes only when settings change): repos and their check commands, default worker provider, and the memory notes. The app says "the agent reads these at the start of every session", so a memory change takes effect at the next session start or compaction, not mid-session.
3. **Live state** is not in the system prompt. It goes in a `context` event appended before each request: open tasks with status, open PRs, the current plan version, plan-limit headroom per worker provider, and the active decisions (one line each, derived from the log). It is logged, so the model's input stays reconstructable.

**PR names.** Each PR has Oasis's `id` (1, 2, 3, global) and, once opened on GitHub, its `number`. Live state and `user_action` (`pr`, `pr_number`) carry both. Tools take the `id`; the core prompt tells the lead to name a PR to the user by its GitHub number (#8).

**Pushback** is one global setting (Settings → Agent, default Balanced). The core prompt includes the chosen level's rule:

- Gentle: flag conflicts, then do what was asked.
- Balanced: stop and ask when a request undoes an earlier choice or risks the plan.
- Firm: question scope, ask for a check first, argue for the simpler plan.

## Memory

- Workspace memory notes are free text in Workspace settings → Memory. They sit in system-prompt layer 2. The user adds, edits and deletes them there.
- The user's name (`settings.user_name`, set in Profile) also sits in layer 2 when set, so it is part of the per-workspace snapshot and changes at the next session start or compaction.
- The agent may propose a note with `oasis.propose_memory`. The app shows a **memory card** above the composer, separate from the ask card: the proposed note as editable text, the reason in one line, and "Discard" and "Save to memory". Saving stores the text as you left it. The chat then shows a "Saved to memory" row that opens to the note. Discard leaves a quiet "Memory not saved" row, so the agent knows.
- The session itself is the agent's short-term memory; compaction summaries carry it forward.
- No hidden memory: the agent knows only what the log and the notes hold.

## Compaction

The context ring in the app shows usage against the **context limit**. It defaults to the model's full window from pi-ai's catalog (1M for `deepseek-flash`). The user can set a lower limit in tokens, for example 300K, to compact sooner: per workspace (`workspace.update`), else the Mac's default (`settings.update`, also set by the `oasis` terminal setup). The app shows the windows from the snapshot's `lead_catalog` and labels an inherited limit "Default".

The aim is a lean context. Even at a 98% cache discount, every request pays for the whole context again, and a smaller context also keeps the model focused. Compaction has two tiers, cheapest first. Both are recorded as `compacted` events, and the request builder rebuilds them from the log, so a replay gives the same request.

**Tier 1: prune (no model call).** At `compact_prune_ratio` of the context limit (default 0.5), old tool results become stubs and old thinking is dropped. "Old" means before the last `compact_keep_turns` user turns. A stub reads `[output of <tool> <short target> removed — run it again to see it]`. Only results of 400 bytes or more are stubbed. Results of `ask_user`, `propose_plan`, `request_approval`, `propose_memory` and `record_decision` are never pruned. A prune that would save under 2,000 tokens is skipped. The event is `compacted` with `reason: "prune"`, `prune_before_seq`, `pruned_results`, `pruned_thinking`, and token counts; its `summary` is empty. A later prune only moves `prune_before_seq` forward.

A prune changes the cached prefix, so it runs only at a turn boundary, and only when the cache is cold (no request in the last 5 minutes) or the context is 0.1 over the prune ratio. Mid-turn and with a warm cache it waits.

**Tier 2: rolling summary.** At `compact_summary_ratio` (default 0.8), the lead model summarizes everything except a verbatim tail. The tail is the latest user turns: at most `compact_keep_turns` turns (default 4) and at most `compact_keep_tokens` tokens (default 12,000, by a size estimate of the log events), but never less than the last user turn, even if that turn alone is over the budget. The cut is at a user message. The aim is a context of about 30K tokens after a summary (system prompt, tools, summary, tail). If everything already fits the tail, the lead falls back to keeping only the last turn. `compacted.keep_from_seq` is the first event kept verbatim; a log without it keeps the last 2 turns, as before. A later summary folds the earlier one in, so there is one summary at a time. `compact_model` (`provider/model`) names a cheaper summarizer; the event records it in `summary_model`. Tasks, PRs, plans and pending asks come back in every `context` event, so the summary skips them. The summary also skips decisions, which are kept apart (below).

**Triggers.**
- **By size:** at a turn boundary, over the prune ratio runs tier 1 (rules above); over the summary ratio runs tier 2.
- **By idle time:** after 50 minutes without a message, and only when the whole request context is over `compact_idle_min_tokens` (default 60,000), tier 1 runs, then tier 2 if the context is still over that floor. A small session is not worth a summary call. `compact_idle_mode` picks when:
  - `before_cache_expiry` (default): the minute sweep runs it at 50 minutes, not 60: Anthropic's prompt cache lives 1 hour, so the summary call still reuses the cached prefix.
  - `on_return`: nothing runs while idle. When the next message arrives, the rule is judged on the log as it was before that message (50 minutes since the last message, over the floor), and the compaction runs before that turn's first request; the new message is in the kept tail. Costs a cold summary call, but only for sessions the user comes back to.
  - `never`: no idle compaction; size and by-hand still run.
- **By hand:** "Compact now" on the Usage sheet runs tier 1, then tier 2. It returns the summary event, else the prune event.
- No fixed nightly run: the idle rule already covers overnight.

**Search.** `oasis.search_history {query, limit?}` is read-only and searches the whole session log, including what a prune or summary hid. Every term must match, case-insensitive. Each hit has `seq`, a timestamp and a snippet, best score first, then newest. Tool results are read from the spill blobs. The default limit is 10 and the cap is 30.

## Decision log

A decision is something the user settled that the agent must keep to. The log is part of the session log, so it survives every compaction.

- `oasis.record_decision {title, decision, why, rejected?, source_seq?}` appends a `decision` event. The id is `d1`, `d2`, and so on. A second record with the title of an active decision is refused. `source_seq` is the user message the decision came from; it defaults to the latest user message, and an explicit value must be a user message of this session.
- Only the user changes a decision: `decision.update {workspace, id, status: active|retired, note?}` appends a `decision_updated` event. Nothing is edited or deleted, so the history stays. The agent has no tool to retire one; it asks.
- **In every request:** active decisions are one line each (`d3 · title: decision`) under a `decisions` key in the live-state `context` message. `oasis.read_decision {id}` returns the full text with why, rejected options and history. They are derived from the log at build time and are not stored in the `context` event or the system prompt. The cached prefix does not change when a decision is recorded; only the last, volatile message does.
- **Before every tier-2 summary,** the daemon runs one short model step: the lead's own request (same system prompt, tools and log, so the cache is warm) plus an instruction to record anything decided that is not yet recorded, with an index of the user messages about to be summarized. Only `oasis.record_decision` calls from the reply run (at most 8). It is best effort and never blocks the summary. It is skipped when the tool is not registered.
- **Worker briefs** get the active decisions after the worker rules.
- **Export:** with `decisions_export` on (settings), the daemon adds one instruction to every worker brief: keep `docs/decisions.md` in sync in the PR, with all decisions, retired ones marked, and a "Retired:" line of ids. The lead is not involved. It is a plain instruction, not a file the daemon writes, because only a worker has a branch to put it on.

## Cost and balance

Oasis's own loop takes API keys only. It never signs in to a Claude, ChatGPT or other subscription plan, so its usage never counts against one. Subscriptions are used only through the vendor CLIs: the vendor lead and the workers. Each lead provider is marked `billing: api` or `billing: subscription`:

- **API** (every provider on Oasis's own loop): money is the measure. Show cost, balance and averages. A provider with no API-key login (sign-in only, such as `openai-codex`) is not offered. A stored sign-in left by an earlier version is ignored and not read; deleting the provider's key removes it.
- **Subscription** (a vendor lead, `runtime: "vendor"`): plan windows are the measure. They are the CLI's own windows, shown in its row like the worker plans. Tokens and cache ratios still show. No dollar figure, because a catalog price would be misleading.

For both:

- Every response's usage is stored: uncached input, cache hits, cache writes, output, reasoning tokens, cost, and whether the cost was billed by the provider or estimated from catalog rates (pi-ai's `totalFromProvider`).
- The daemon rolls this up per day, per workspace and per model: tokens, cost, cache-hit ratio, input-to-output ratio, and a 7-day average per day.
- **DeepSeek cost:** DeepSeek's usage reports `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens` but no cost. pi-ai's catalog uses the peak rates, so the daemon prices each request itself with the peak or off-peak rate for its time.
- **Balance:** where the provider has a balance API, the daemon reads it every 15 minutes and after each turn, and stores it with the read time. Providers without one show spend only.
- **DeepSeek balance:** `GET https://api.deepseek.com/user/balance` returns `is_available` (enough balance to call the API) and `balance_infos`: a list of `{currency (CNY or USD), total_balance, granted_balance, topped_up_balance}`, with amounts as strings. Taken from DeepSeek's docs; the live call is checked during the build.
- `oasis usage` prints all of this in the terminal. The app shows it on a spend card in the Usage sheet (see "App changes").
- No spending cap. The provider's own balance is the limit.

## Failures

- Provider errors retry with backoff (3 tries) at the step boundary, never mid-tool.
- After that the agent stops: an error row in the chat and a system inbox item, with Retry. It never switches model silently.
- **Usage limits wait for the reset.** When the failure is a limit (`rate_limited` or `quota_exceeded`) and its reset is known, the `error` event also carries `resume_at`. The reset comes from the error text (`resets_at`, `retry-after`), else, for a vendor lead, from the CLI's own plan windows in the LimitBook (the earliest reset of a window at 95% or more). The lead then makes no call for that workspace: new messages wait in the log. At `resume_at` the daemon runs the stopped turn again, which reads everything that arrived. With an API key a limit error that names no reset waits 5 minutes. A park whose reset has passed never holds back a new message. A restart reads the same from the log (an `error` with `resume_at` and no `turn_started` after it) and arms the timer again, or resumes at once when the reset has passed. Retry by hand runs a turn at once, which ends the wait.
- **`lead_fallback_model`** (setting, `provider/model`, default none): at a limit with a known reset the lead switches to this model instead of waiting. The `error` event names it in `fallback_model`, the turn runs again at once on it, and every turn uses it until `resume_at`; then the lead's own model is back. A limit hit on the fallback itself waits for its reset. This is the one model switch the lead makes, and the chat shows it. The fallback keeps the lead's billing label and context limit setting; compaction still uses the lead's own (or `compact_model`).

## App changes this needs

The app's UI was built before these decisions. Each item is a small change in `ios/`:

1. **Usage sheet, lead line:** shows the API provider and model ("DeepSeek API · deepseek-flash"), not a CLI plan.
2. **Usage sheet, usage card** that follows the lead's billing. API: balance with its read time, today's cost, 7-day average per day. Subscription: each plan window's share used and reset time. Both: tokens today, cache-hit ratio, input-to-output ratio.
3. **Agent picker** (Settings → Agent, Workspace settings → Agents): lists API providers and their models, not CLI plans.
4. **Context limit setting:** tokens before auto-compaction, defaulting to the model's full window. Settings → Agent also sets the prune point, the summary point, the verbatim turns and the summary model.
4a. **Decisions page:** Workspace menu → Decisions (and Workspace settings). Each decision shows date, title, decision, why, rejected options, status and its source message; Retire and Restore send `decision.update`.
5. **Memory card:** the editable proposal card with Discard and Save to memory, and the two rows it leaves.
6. **Antigravity plan limits:** show its two model groups, each with a weekly and a 5-hour window, in Worker plans.
7. **API keys and balances:** Settings lists each API provider with its key status (set or missing, never the key) and its latest balance with the read time. Adding a key sends it once to the Mac, which stores it in the Keychain; the phone keeps nothing.

## Testing

- A scripted fake provider replays recorded responses, so loop tests cost nothing.
- Golden tests: a recorded session log must rebuild the exact same request.
- Vendor lead: a fake `AgentRuntime` starts the real MCP bridge and calls the tools over it (`start_worker`, `ask_user` pause and resume after a restart, the read-only policy). No vendor CLI runs.

## Environment

Values (API keys, tokens, test accounts) live only in the vault; the manifest `.oasis/env.yml` in each repo lists names. See [environment.md](environment.md).

- `oasis.env_propose` pauses the turn and shows a manifest card. `ask.answer` with text edits the manifest; Oasis validates it, queues a worker task on branch `oasis/env-manifest` that writes the file, and resumes the lead with the task id. `skipped` discards it.
- `oasis.env_request` logs an `env_requested` event, shows the card, and pauses. When the user closes it, the lead hears each name's status, never a value.
- A message that holds a key shape or a stored vault value is refused by `chat.send` (and by `ask.answer` text) with `looks_like_secret`; the log never holds it.
- Tell workers to run anything that needs values with `oasis run <profile>`; the system prompt says so. A vendor lead gets its own task token and port in its environment.
