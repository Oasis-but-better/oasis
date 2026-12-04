# Milestone 1 spec: mail

Oasis is a switchboard. It never runs its own agent loop, never reasons and never shows agent transcripts. Agent tools do the work. Agent-kit skills (repo `~/agent-kit`, installed to `~/.agents/skills`) say how. All mail lives inside Oasis (no SMTP).

Vocabulary: workspace = mailbox, identity `<tool label> · <workspace name>` (derived, not stored). Thread = one piece of work, the durable record. Session = one hidden, disposable agent run serving a thread.

## 1. Goal and definition of done

**Goal:** one thread end to end on both Claude Code and Antigravity: compose from iPhone or TUI, the agent works, sends a question, the owner replies, the agent ends with a done mail carrying a PR link.

**Done when all hold:**
1. `scripts/verify.sh --full` prints `VERIFY PASS`.
2. `daemon/src/mail/mail.e2e.test.ts` passes with the fake agent: compose, question, reply, done (PR link and one attachment).
3. Parser tests pass for recorded fixtures of both tools: `daemon/src/agents/claude.test.ts`, `daemon/src/agents/agy.test.ts`.
4. On this Mac, `OASIS_E2E_REAL=1 npx vitest run src/agents/real.e2e.test.ts` (skipped by default) completes one thread per tool.
5. `docs/protocol.md` lists every new entity, command and field in section 4. A test fails if `COMMAND_NAMES` has a name missing from that file.
6. TUI: `oasis` opens on the Inbox. The key flow (compose, thread, reply, archive, stop) works, shown by `daemon/src/tui/inbox.test.tsx` and a real session.
7. iPhone: the Inbox is the home screen. Compose, thread, reply, forward, archive, stop work in a simulator against a real daemon. Screenshots of inbox, thread with question, thread with done and an attachment preview are in the PR.
8. The iOS build command in `AGENTS.md` succeeds.
9. Killing the daemon mid-turn and restarting leaves no session in `working`, and the thread has a system mail.
10. No file imports from `oasis-deprecated`. `grep -rn "mcp-mail" daemon/src` shows one CLI entry.

## 2. Lane 0: spike (job type `investigate`)

Run before B and C start. Use a scratch dir, a throwaway git repo and `--session-id`/prompts that cost little. Never print or store secrets. Output: `docs/spike-m1-findings.md` (per item: PASS, CHANGE with the new rule, or UNKNOWN) and raw NDJSON fixtures in `daemon/src/agents/fixtures/<tool>-<case>.ndjson`. The note must say which lanes below change.

| # | Question | Method |
|---|---|---|
| S1 | `agy -p` lost output or hang, piped vs PTY | 20 runs each of a trivial prompt with `--output-format stream-json`: stdout pipe with stdin closed, and node-pty at 10000 cols. Count empty, truncated and hung runs (kill at 120 s). Refs: antigravity-cli #76, #318 |
| S2 | stream-json shapes, both tools | Record: plain answer, tool use, denied tool, MCP tool call. Note the session id event and field, turn start, turn end and result, errors |
| S3 | Resume | `claude -p --resume <id>`, `agy -p --conversation <id>`. Also a bad id: exit code, events, time to fail. This defines the "resume failed" signal |
| S4 | MCP stdio in print mode | 20-line server with a `ping` tool. Claude: `--mcp-config` (no `--strict-mcp-config`). agy: inline `--settings` JSON or `agy mcp add`. Confirm the tool runs with no prompt when allowed (`--allowedTools mcp__oasis-mail__*`, agy `permissions.allow`) |
| S5 | Ask and end turn | Prompt: call `ask_owner`, then stop. 10 runs per tool. Does the process end? How fast? Decide the fallback (SIGTERM after N s once the daemon has the question) |
| S6 | Env into the MCP child | Is the session id in the MCP server env reachable in both tools? |
| S7 | Silent denial | Claude `permission_denials` in the result. agy stderr soft-deny text. Record exact lines |
| S8 | Limit hit | Record any known quota or limit event shape. UNKNOWN is allowed; then limit_hit is wired from the result error and tested on a synthetic fixture |
| S9 | `node:sqlite` FTS5 | `PRAGMA compile_options` in Node 25 |
| S10 | PTY and JSON | Do PTY-mode stream-json lines stay whole? What must be stripped? |

## 3. Lanes

Order: 0, then A. Then B, C, D and E in parallel (they build on A's contract). F any time after 0.

### Lane A: daemon mail store and protocol
**Goal:** durable threads, mails and sessions, with the protocol to read and change them.
**Criteria:**
1. Migration 4 `mail` creates `threads`, `mails`, `sessions` (columns in section 4) with indexes on `mails(thread, seq)` and `threads(workspace, updated_at)`. FTS5 table if S9 passes, else `LIKE` search.
2. `MailStore` API: `compose`, `addMail`, `upsertProgress`, `markRead`, `archive`, `setSession`, `deriveThreadState`, `search`. Every write goes through `store.runCommand` or `store.transaction`. Bodies pass the same redaction as entities.
3. `deriveThreadState` follows the table: archived, then done, then session `working` is `waiting_on_agent`, else `waiting_on_owner`. Table test covers all seven session states.
4. `progress` is one mail per thread, updated in place (`revision` rises, id stable, unread unchanged).
5. Attachments reject paths that leave the workspace after realpath (reuse `FileReader` containment).
6. Contract updated: `contract/mail.ts`, `entities.ts` (`thread`, `mail`, `session`, `mail_thread`, `mail_search`), `ENTITY_NAMES`, `commands.ts`, `COMMAND_NAMES`, `guards.ts`. `snapshot.threads` holds up to 200 non-archived thread summaries.
7. Read commands `mail.thread`, `mail.search`, `mail.threads` wired in `READ_COMMANDS`, `READ_ENTITY`, `readId`.
8. Agent token: `sourceOf` returns `"agent"` for devices named `agent:<session>`, so `appConnected` ignores them.
9. `docs/protocol.md` updated.
**Files:** create `daemon/src/mail/{store.ts,state.ts,handlers.ts,index.ts,mail.test.ts}`, `daemon/src/contract/mail.ts`. Modify `daemon/src/store/schema.ts` (append only), `contract/{entities,commands,guards,frames,index}.ts`, `server/{server,snapshot}.ts`, `daemon/daemon.ts` (register), `docs/protocol.md`, `docs/README.md`.
**Check:** `cd daemon && npx vitest run src/mail src/contract src/server && ../scripts/verify.sh --fast`
**Depends on:** 0 (S9). **Not:** touch runner code.

### Lane B: daemon runner and state machine
**Goal:** start, resume, stop and watch `claude -p` and `agy -p`, and turn signals into session states.
**Criteria:**
1. `AgentAdapter` interface (`start`, `resume`, `parse`) with `claude.ts` and `agy.ts`. Parsers read the S2 fixtures into `turn_start`, `session_id`, `turn_end`, `result`, `denial`, `limit` events.
2. Streaming process spawn (a new file; `cli/runner.ts` buffers and cannot be used). It runs on pipes or a PTY per tool, as S1 decides. `pty.ts` gets a generic `spawnCommand(file, args, env, cwd)` next to the shell spawner.
3. One process per turn. Prompt on stdin or argv per S2. The mail MCP is injected per session (config built in code, never written into the workspace).
4. State machine, signals only: `working` (turn started), `needs_you` (question mail then turn end), `idle` (turn end with no question or done), `done` (done mail), `stopped` (owner stop), `limit_hit` (S8 signal), `failed` (spawn error or non-zero exit with no result). Silence timeout `OASIS_SILENCE_MS` (default 600000) writes a system mail and keeps `working`.
5. Resume rule (fixed): reply resumes by vendor id. If the process ends before `session_id` or `turn_start` is seen, spawn a new session with the thread's mails as the brief and write a system mail.
6. Denials (S7) become system mail, one per run.
7. On daemon start, sessions left `working` become `failed` with a system mail. On shutdown, children get SIGTERM.
8. A scripted fake adapter (`fake.ts`, only when `OASIS_DEV=1` or injected in tests) drives lanes D and E.
9. Handlers: `mail.compose`, `mail.reply`, `mail.forward`, `mail.stop`.
**Files:** create `daemon/src/agents/{adapter.ts,claude.ts,agy.ts,spawn.ts,session.ts,manager.ts,fake.ts,index.ts}`, tests and fixtures. Modify `terminal/pty.ts`, `daemon/daemon.ts`.
**Check:** `cd daemon && npx vitest run src/agents && ../scripts/verify.sh --fast`
**Depends on:** 0, A. **Not:** `docs/protocol.md` fields A owns.

### Lane C: Oasis MCP mail server
**Goal:** the stdio server agents use to write mail.
**Criteria:**
1. `oasis mcp-mail` speaks MCP over stdio (`initialize`, `tools/list`, `tools/call`). Env: `OASIS_SESSION`, `OASIS_THREAD`, `OASIS_TOKEN`, `OASIS_URL`.
2. Tools: `send_mail(type, subject, body, attachments[])` (types `report|approval|progress`), `ask_owner(subject, body)`, `mark_done(summary, pr_url?, attachments[])`, `search_mail(query, workspace?)`.
3. `ask_owner` result text tells the agent to end its turn now.
4. Each call goes to the daemon on loopback with the session token (commands `agent.*`, section 4). The daemon rejects other thread ids and attachments outside the workspace.
5. The token is minted at session start, revoked at session end.
6. A bad call returns an MCP error, not a crash. The server exits when stdin closes.
**Files:** create `daemon/src/mcp/{server.ts,tools.ts,client.ts,mcp.test.ts}`. Modify `daemon/src/cli/main.ts` (case `mcp-mail`), HELP text. Handlers `agent.*` live in `mail/handlers.ts` (A).
**Check:** `cd daemon && npx vitest run src/mcp` plus a test that spawns `oasis mcp-mail` against a test daemon.
**Depends on:** 0 (S4, S6), A. **Not:** vendor config files.

### Lane D: TUI inbox
**Goal:** parity with every daemon mail feature.
**Criteria:**
1. `client.ts` keeps `threads`, `mailThreads` from snapshot and state frames.
2. `Inbox.tsx` is the first Home item and the default screen: thread rows with state, workspace, subject, unread dot. `/` filters.
3. Thread view lists mails, type and sender. Keys: `r` reply, `f` fresh reply, `w` forward, `a` archive, `s` stop, `o` list attachments.
4. Compose: pick workspace, tool, text.
5. Search by `/` calls `mail.search`.
6. `tui.md` lists the new keys.
**Files:** create `daemon/src/tui/{Inbox.tsx,Thread.tsx,Compose.tsx,inbox.test.tsx}`. Modify `tui/{App.tsx,client.ts}`, `daemon/tui.md`.
**Check:** `cd daemon && npx vitest run src/tui && ../scripts/verify.sh --fast`
**Depends on:** A (contract), B's fake for the real-flow test.

### Lane E: iOS inbox, thread, compose
**Goal:** the inbox is the home screen.
**Criteria:**
1. `Projection.swift`, `LiveSync.swift`, `Model.swift` hold `threads` per machine; `DiskCache` caches them.
2. `Inbox.swift` replaces `HomeView` content as the Home screen; workspaces move to the sidebar and a section below.
3. Thread screen: mails by type, progress shown as one live row, question/approval with a reply box, done mail with PR link and attachment rows that open `.file(ws, path)` in `FilePreviewView`.
4. Menus: Reply fresh, Forward, Archive, Stop.
5. Compose sheet: workspace, tool, text.
6. On foreground the app refreshes (`store.refreshLive()`). No push.
7. Fonts, tokens and Liquid Glass follow `AGENTS.md`.
**Files:** create `ios/Sources/{Inbox.swift,MailThread.swift,Compose.swift}`. Modify `App.swift` (Screen, routes), `Home.swift`, `Model.swift`, `Live/{LiveSync,Projection,Wire}.swift`, `ios/README.md`.
**Check:** build command in `AGENTS.md`, then a simulator run against a daemon with `OASIS_DEV=1`; screenshots.
**Depends on:** A, B fake.

### Lane F: agent-kit mail skill (spec only, repo `~/agent-kit`)
Required content of `skills/oasis-mail/SKILL.md`:
1. Description triggers on tasks given through Oasis (env `OASIS_THREAD` set).
2. When to call `send_mail` (report at milestones, one `progress` mail updated), `ask_owner` (a real decision, then end the turn), `mark_done` (always last, with `pr_url` and attachments).
3. Always end with `mark_done` or `ask_owner`. Never both.
4. Attach evidence files by workspace-relative path. Same files go in the PR per the existing PR rule.
5. Use `search_mail` before asking something already answered.
6. Tool-neutral wording (Claude and Antigravity).
**Check:** `install.sh --check` in agent-kit passes.

## 4. Protocol sketch

Tables: `threads(id, workspace, tool, subject, created_at, updated_at, archived_at, forwarded_from, unread)`; `mails(id, thread, seq, type, sender, subject, body, attachments, pr_url, session, revision, created_at, updated_at, read_at)`; `sessions(id, thread, tool, vendor_id, state, pid, started_at, ended_at, end_reason)`.

**Entities (state frames):**
- `thread` (id = thread): `{ id, workspace, tool, identity, subject, state, session_state, unread, last: { type, sender, preview, at }, pr_url?, archived }`.
- `mail`: `{ id, thread, seq, type, sender, subject, body, attachments: [{ path, name, bytes }], pr_url?, revision, created_at, updated_at }`.
- `mail_thread` (read reply, id = thread): `{ thread, mails[], session: { state, tool } }`.
- `mail_search` (id = query): `{ query, hits: [{ thread, mail, snippet }] }`.
- `snapshot.threads?: Thread[]`.

**Commands from the app** (all need a live Mac):
- `mail.compose { workspace, tool: "claude-code"|"antigravity", body, subject? }` returns `{ thread }`
- `mail.reply { thread, body, fresh? }`
- `mail.forward { thread, tool, workspace?, note? }` returns `{ thread }`
- `mail.archive { thread }`, `mail.stop { thread }`, `mail.mark_read { thread }`
- reads: `mail.threads { workspace?, archived?, cursor? }`, `mail.thread { thread }`, `mail.search { query, workspace? }`

**Agent commands** (session token only): `agent.send_mail { type, subject, body, attachments? }`, `agent.ask_owner { subject, body }`, `agent.mark_done { summary, pr_url?, attachments? }`, `agent.search_mail { query, workspace? }`.

**Enums:** mail type `report|question|approval|progress|done|system`; sender `owner|agent|system`; session state `working|needs_you|idle|done|stopped|limit_hit|failed`; thread state `waiting_on_agent|waiting_on_owner|done|archived`.

## 5. Global out of scope
Routines, front-desk agent, agent-to-agent delegation, shared browser, push notifications, web client, ACP or SDK, workspace memory (only `search_mail`), Codex and Kimi as mail tools, per-workspace permission UI, editing agent settings files, showing transcripts.

## 6. Open questions (design-changing)
1. **MCP to daemon channel.** Default here: loopback WebSocket with a per-session token, new source `agent`. Alternatives: unix socket, or the MCP writing SQLite itself.
2. **Attachments** are stored as workspace paths. Files can change or vanish (branch switch). Copy into `~/.oasis/blobs` (table `blobs` exists, unused) or keep paths?
3. **Offline compose.** The iOS outbox queues some commands. Default here: `mail.*` need a live Mac. Queue compose and reply instead?
4. **Pre-approval storage.** Default here: Oasis only allows its own mail MCP tools and relies on each workspace's own agent settings. Confirm, or should Oasis write per-workspace permissions?
5. **MCP implementation:** hand-written JSON-RPC (no new dependency, `package.json` pins exact versions) or `@modelcontextprotocol/sdk`?
6. **Forward target.** Same workspace only, or any workspace? Default here: optional `workspace`, same by default.
7. **Reply to archived or done thread.** Default here: unarchives and resumes.
8. **Legacy tables** `events`, `tasks`, `plans`, `prs`, `usage` and `blobs` from the old harness are unused. Leave them.
9. **PR link.** Store as sent, or verify with `gh` and flag mismatch? Default here: store, no check.
10. **Multi-repo workspaces.** The agent cwd is `workspace.folder`; the PR repo is not known to Oasis.
