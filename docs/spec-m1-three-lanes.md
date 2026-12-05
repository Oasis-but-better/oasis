# Milestone 1 spec: three lanes (Machine, Workspace, Inbox)

Supersedes `docs/spec-m1-mail.md`. That draft used an email model (subjects, mail types, lanes 0 and A–F). Its adapters, streaming spawn, MCP server, migration and test ideas are reused here. The product model below is decided. Do not reopen it.

Oasis is an agent-agnostic control plane on the Mac. It has no agent loop. Agents run in print mode: Claude Code (`claude -p`, stream-json, resume by session id) and Antigravity (`agy -p`). The new iPhone app was built as `ios-next/` (bundle `dev.oasis.next`, scheme `OasisNext`) beside `ios/`. It has since replaced `ios/` as the one Oasis app (bundle `dev.oasis.app`, scheme `Oasis`); paths below that say `ios-next/` now live in `ios/`.

## 1. Goal

From the iPhone, in one workspace: type `@Claude` or `@Antigravity` and an ask. The agent works on the Mac in a hidden session. One rich Markdown reply comes back, with evidence images. If the agent asks a question, the owner answers in the thread and the same session resumes.

## 2. Definition of done

1. `scripts/verify.sh --full` prints `VERIFY PASS`. It now also builds `ios-next` and runs `OasisNextTests`.
2. `daemon/src/inbox/inbox.e2e.test.ts` passes with the fake agent: send, question, owner answer resumes the same vendor session, reply with Markdown, one image and a PR link, mark done, a reply to the done thread reopens it.
3. Synthesis: a fake run that exits without calling a tool yields a reply from its final result text. A run that fails with no text yields a system note and status `failed`. No thread stays `working` after its process ends.
4. Restart: kill the daemon mid-run and start it. The run is `interrupted`, the thread has a system note, and a reply resumes the vendor session.
5. Parser tests pass on recorded fixtures: `daemon/src/agents/claude.test.ts`, `daemon/src/agents/agy.test.ts`.
6. `daemon/src/mcp/mcp.test.ts` spawns `oasis mcp-mail` against a test daemon: `reply`, `ask` and `search_mail` work. A bad or revoked token fails. An attachment outside the allowed roots fails.
7. `daemon/src/contract/docs.test.ts` fails if any name in `COMMAND_NAMES` or `ENTITY_NAMES` is missing from `docs/protocol.md`.
8. Real check, on this Mac, against the dev daemon: `OASIS_E2E_REAL=1 npx vitest run src/agents/real.e2e.test.ts` completes one thread per agent (skipped by default).
9. In the simulator, against the dev daemon with fake agents: lane switch, workspace switch, Agents section, inbox filters, compose with @, thread with question and answer, reply with table, checklist, code, PR link and two images, full-screen zoom, mark done, reopen, reply in new session, forward, session details. Screenshots of each go in the PR.
10. The installed daemon is untouched: after all dev runs, `sqlite3 "file:$HOME/.oasis/data/oasis.db?mode=ro" "select max(id) from migrations"` still prints the value it printed before (today `3`).
11. `grep -rn "mcp-mail" daemon/src/cli/main.ts` shows one CLI entry. `ios/` has no diff.

## 3. Out of scope

TUI inbox (Lane T, later). Push notifications (a setting, shown off). Delegation between agents. Phone-side offline queue. Codex or other agents. Shared browser. Writing agent settings files to enforce pre-approved actions. Showing session transcripts on the phone. Inbox search UI on the phone. Changes to `ios/`.

## 4. Data model: migration 4 `inbox`

Append to `daemon/src/store/schema.ts`. Legacy tables (`events`, `tasks`, `plans`, `prs`, `usage`, `blobs`) stay unused.

```sql
CREATE TABLE threads (
  id             TEXT PRIMARY KEY,
  workspace      TEXT NOT NULL,
  agent          TEXT NOT NULL,            -- 'claude-code' | 'antigravity'
  title          TEXT NOT NULL,            -- first line of the first message, max 80 chars
  session        TEXT,                     -- current vendor session id; NULL starts fresh
  status         TEXT NOT NULL CHECK (status IN ('queued','working','replied','question','failed','stopped')),
  done_at        TEXT,
  forwarded_from TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX threads_ws ON threads (workspace, updated_at);
CREATE TABLE messages (
  id          TEXT PRIMARY KEY,
  thread      TEXT NOT NULL REFERENCES threads(id),
  seq         INTEGER NOT NULL,
  sender      TEXT NOT NULL CHECK (sender IN ('owner','agent','system')),
  kind        TEXT NOT NULL CHECK (kind IN ('ask','reply','question','note')),
  body        TEXT NOT NULL,                -- Markdown
  pr_url      TEXT,
  worked_ms   INTEGER,
  run         TEXT,
  synthesized INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  read_at     TEXT,
  UNIQUE (thread, seq)
);
CREATE TABLE attachments (
  id      TEXT PRIMARY KEY,
  message TEXT NOT NULL REFERENCES messages(id),
  sha256  TEXT NOT NULL,
  name    TEXT NOT NULL,
  mime    TEXT NOT NULL,
  bytes   INTEGER NOT NULL,
  width   INTEGER,
  height  INTEGER
);
CREATE TABLE runs (
  id             TEXT PRIMARY KEY,
  thread         TEXT NOT NULL REFERENCES threads(id),
  agent          TEXT NOT NULL,
  vendor_session TEXT,
  state          TEXT NOT NULL CHECK (state IN ('queued','running','ended')),
  outcome        TEXT CHECK (outcome IN ('replied','asked','synthesized','failed','stopped','resume_failed','limit_hit','interrupted')),
  pid            INTEGER,
  exit_code      INTEGER,
  token_hash     TEXT,
  denials        TEXT,                     -- JSON array of denied tool names
  log_path       TEXT,
  started_at     TEXT,
  ended_at       TEXT
);
CREATE INDEX runs_thread ON runs (thread, started_at);
```

Rules:
- One run = one process = one turn. A vendor session spans many runs.
- `worked_ms` on an agent message = sum of run durations since the last owner message. The app shows "Worked 14 min".
- Unread = agent or system messages with `read_at IS NULL`.
- Bodies pass the store's existing redaction.
- Search (`search_mail`) uses `LIKE` over `messages.body` and `threads.title` in the same workspace. No FTS in M1.
- Raw stream output goes to `<data>/runs/<run>/stream.ndjson` (0600). It never leaves the Mac.
- Blobs: `<data>/inbox-blobs/<ab>/<sha256>`, content-addressed, written once. `<data>` is `paths.data` (`~/.oasis/data`).

Workspace settings live in the existing workspace JSON (no new table). New optional fields, default when missing:
- `agents: { "claude-code": { enabled: boolean }, "antigravity": { enabled: boolean } }`. Default: enabled when that CLI is installed.
- `preapproved: { checks: boolean, push_pr: boolean }`. Default: both `true`. In M1 these are instructions in the brief, not enforcement. Enforcement stays in each workspace's own agent settings (decision 4).

## 5. Protocol additions (`docs/protocol.md`)

New section "Inbox". All commands need a live Mac ("Queues while away": No).

**Entities (`state` frames):**

| Entity | Id | Value |
|---|---|---|
| `thread` | thread id | `{ id, workspace, agent, title, status, done, unread, last: { sender, kind, preview, at }, worked_ms?, pr_url?, forwarded_from?, created_at, updated_at }` |
| `message` | message id | `{ id, thread, seq, sender, kind, body, pr_url?, worked_ms?, synthesized, attachments: [{ id, sha256, name, mime, bytes, width?, height? }], created_at, read_at? }` |
| `inbox_threads` (read) | `<workspace>\|<filter>\|<cursor or 0>` | `{ workspace, filter, threads: Thread[], next_cursor? }` |
| `inbox_thread` (read) | thread id | `{ thread: Thread, messages: Message[] }` |
| `inbox_session` (read) | thread id | `{ thread, agent, vendor_session?, folder, resume_command?, runs: [{ id, state, outcome?, exit_code?, denials, started_at?, ended_at?, log_path }] }` |
| `blob` (read) | `<sha256>\|<offset>` | `{ sha256, mime, bytes, offset, data (base64, 512 KiB raw at most), eof }` |

`status`: `queued`, `working` ("<Agent> is on it"), `replied`, `question`, `failed`, `stopped`. `done` is separate. `preview` is plain text, Markdown stripped, max 140 chars.

`snapshot.threads?: Thread[]`: every thread that is not done, plus done threads updated in the last 7 days, max 1000. The app derives unread counts per workspace from it. `workspace` values gain `agents?` and `preapproved?`.

**Commands from the app:**

| Command | Args & behavior |
|---|---|
| `inbox.send` | `{ workspace, agent, text }` → `{ thread }`. Fails if the agent is not enabled for the workspace. Starts a run. |
| `inbox.reply` | `{ thread, text, fresh? }`. Adds an owner message. Clears `done_at` (decision 7). Resumes `threads.session`, or starts fresh with the thread as the brief when `fresh` or no session. If a run is active, the message waits and starts the next turn when the run ends. |
| `inbox.done` | `{ thread }`. Sets `done_at`. Stops an active run (SIGTERM). |
| `inbox.reopen` | `{ thread }`. Clears `done_at`. Starts nothing. |
| `inbox.forward` | `{ thread, agent, note? }` → `{ thread }`. New thread, same workspace, another enabled agent (decision 6), `forwarded_from` set, fresh session with the old thread as the brief. |
| `inbox.read` | `{ thread }`. Marks all its messages read. |
| `inbox.threads` | read: `{ workspace, filter: "all" \| "unread" \| "done", cursor? }` → `inbox_threads` (50 per page). |
| `inbox.thread` | read: `{ thread }` → `inbox_thread`. |
| `inbox.session` | read: `{ thread }` → `inbox_session`. |
| `blob.read` | read: `{ sha256, offset? }` → `blob`. Only blobs referenced by an attachment. |
| `workspace.update` | gains `agents?` and `preapproved?` (same shapes as above). |

**Agent commands** (agent token only, decision 1): `agent.reply { markdown, attachments?: string[], pr_url? }`, `agent.ask { markdown, attachments? }`, `agent.search { query, limit? }`. The token is minted per run with `issueToken(store, "agent:<run>")`, revoked at run end. `sourceOf` returns `"agent"` for it. Agent connections get no snapshot, no state frames, and may send only `agent.*`. Agent commands fail for any thread but their own.

**Attachments:** each path is resolved with realpath. It must sit inside the workspace folder or the run's out dir (`OASIS_OUT_DIR`, `<data>/runs/<run>/out`). Max 10 files, 20 MB each. The daemon copies the file into the blob store (decision 2), records mime and image size. In the Markdown body, `![alt](<attached path>)` is rewritten to `![alt](oasis-blob:<sha256>)`. Attachments not referenced in the body are shown as a gallery after it. PR links are stored as sent, unchecked (decision 9); the repo comes from the PR URL (decision 10).

**Errors:** `agent_not_enabled`, `unknown_thread`, `run_limit` (more than 4 runs per Mac queue as `queued`, not an error), `attachment_outside_workspace`, `attachment_too_large`, `already_replied`.

Docs that change in the same change: `docs/protocol.md` and `docs/README.md` (Lane D); `docs/connection-and-cache.md` (Lane I: threads and blobs in the disk cache, no offline queue for `inbox.*`).

## 6. Runner, adapters and MCP

**Adapter interface** (`daemon/src/agents/adapter.ts`): `argv(turn) → { file, args, env, stdin }` and `parse(line) → AgentEvent[]`. Events: `session_id`, `result { text, is_error }`, `denial { tool }`, `limit`, `error`.

**Claude:** `claude -p --output-format stream-json --verbose --mcp-config <file> --allowedTools mcp__oasis__reply,mcp__oasis__ask,mcp__oasis__search_mail --append-system-prompt <rules> [--resume <id>] <prompt>`. Session id from the `system/init` line. Result and `permission_denials` from the final `result` line. Binary from the existing `resolveCli` (CLI on PATH, else the app's bundled one), never a shell.

**Antigravity:** `agy -p` with stream-json output and resume by conversation id. Exact flags, MCP injection (inline `--settings` or `agy mcp add`) and pipe versus PTY come from spike D0. The rules are prepended to the first prompt.

**Brief** (`daemon/src/agents/brief.ts`): workspace name and folder, the pre-approved list as plain sentences ("You may run tests and builds. You may push branches and open PRs. Ask for anything else."), and the contract: "End with exactly one call: `reply` when the job is done, or `ask` when you need the owner. Attach evidence images. SWE work still puts evidence in the PR." A fresh session or forward adds the thread transcript (owner and agent messages only).

**Run lifecycle** (`daemon/src/agents/runner.ts`):
1. Mint token, write `<data>/runs/<run>/mcp.json` (0600; holds `OASIS_URL=ws://127.0.0.1:<port>`, `OASIS_TOKEN`, `OASIS_RUN`, `OASIS_OUT_DIR`), spawn with cwd = workspace folder, stdin `/dev/null`, env adds `GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`.
2. Stream lines to `stream.ndjson` and the parser. Store the vendor session id on first sight.
3. On `agent.reply`: write the reply, status `replied`. Wait 120 s for exit, then SIGTERM, then SIGKILL after 10 s. A second `reply` gets `already_replied`.
4. On `agent.ask`: write a `question`, status `question`. Same wait, 30 s.
5. On exit without a tool call: non-empty result text becomes a reply (`synthesized: 1`). Exit code 2 with text becomes a `question`. No text: a system note ("Claude stopped: <reason>. Reply to try again.") and status `failed`.
6. If the process ends before a session id appeared on a resume, outcome `resume_failed`: start once more fresh with the transcript brief and a system note.
7. Denials become one system note per run, naming the tools.
8. Hard cap `OASIS_RUN_MAX_MS` (default 4 h): stop and add a note.
9. At daemon start, runs left `running` become `interrupted` with a note. At shutdown, children get SIGTERM.
10. Max 4 running per Mac (`OASIS_MAX_RUNS`). Extra runs wait as `queued`.

**Fake adapter** (`fake.ts`): a node script run as the "agent". It reads a scenario from the prompt (`[fake:question]`, `[fake:reply-images]`, `[fake:silent-exit]`, `[fake:fail]`, `[fake:slow]`) and calls the real MCP server. Enabled only by injection in tests or `OASIS_FAKE_AGENTS=1`, which makes both agents fake. It ships two small PNG fixtures for image replies.

**MCP server:** `oasis mcp-mail`, stdio, official `@modelcontextprotocol/sdk` pinned exactly (1.32.2 is current on 2026-12-03; pin what `npm install` resolves, plus its `zod` peer, exact). Tools: `reply`, `ask`, `search_mail`. Results tell the agent to stop: "Sent. Your job is done; end now." and "Asked. End your turn now; the answer resumes this session." Errors are MCP errors, never a crash. It exits when stdin closes. The daemon starts it as `process.execPath <own main.js> mcp-mail`, never from PATH.

## 7. Lanes

Lane D and Lane I touch disjoint files. Lane I starts at once on fixtures, then switches to the dev daemon when D lands.

### Lane D: daemon

**D0 spike first (half a day, cheap prompts, throwaway repo):** record NDJSON fixtures for both agents (plain answer, MCP tool call, denial, resume, bad resume id, ask then stop). Run `agy -p` 20 times piped and 20 times in a PTY; count empty, truncated and hung runs. Write findings into the PR body, not a new doc.

**Create (24):**
- `daemon/src/inbox/{store.ts,status.ts,handlers.ts,blobs.ts,index.ts,inbox.test.ts,blobs.test.ts,inbox.e2e.test.ts}`
- `daemon/src/agents/{adapter.ts,claude.ts,agy.ts,fake.ts,spawn.ts,runner.ts,brief.ts,index.ts,claude.test.ts,agy.test.ts,runner.test.ts,real.e2e.test.ts}`
- `daemon/src/agents/fixtures/` (NDJSON per case, two PNGs)
- `daemon/src/mcp/{server.ts,mcp.test.ts}`
- `daemon/src/contract/{inbox.ts,docs.test.ts}`
- `scripts/dev-daemon.sh`, `scripts/dev-token.ts`

**Change (17):** `daemon/src/store/schema.ts` (append migration 4), `daemon/src/contract/{entities,commands,guards,frames,index}.ts`, `daemon/src/server/{server.ts,snapshot.ts}` (read commands, `sourceOf` agent, snapshot threads), `daemon/src/daemon/daemon.ts` (wire store, runner, recovery, shutdown), `daemon/src/workspace/{handlers,manager}.ts` (agents, preapproved), `daemon/src/cli/main.ts` (`mcp-mail`, HELP), `daemon/src/cli/daemonctl.ts` (`OASIS_DEV=1`: no Bonjour, no tailnet listener), `daemon/package.json`, `daemon/package-lock.json`, `docs/protocol.md`, `docs/README.md`, `daemon/README.md`, `daemon/CONTEXT.md`.

`spawn.ts` is a new streaming spawner. `cli/runner.ts` buffers and is not reused. If D0 picks a PTY for agy, add `spawnCommand(file, args, env, cwd)` to `terminal/pty.ts` (one more changed file).

**Test plan:** unit tests per file above; `inbox.e2e.test.ts` runs the whole flow on a temp `dataDir`, a real WebSocket server on port 0, the fake adapter and the real `oasis mcp-mail` child. Gate: `cd daemon && npx vitest run src/inbox src/agents src/mcp src/contract && ../scripts/verify.sh --fast`. Real agents: item 8 of section 2, only on the dev daemon.

### Lane I: iOS (`ios-next/` only)

**Navigation:** a native bottom tab bar switches Inbox (the tab the app opens on), Workspace and Settings; each tab keeps its own navigation stack, and the selected tab fades in. The iOS app has no Machine tab: each Mac's details live on its Mac page in Settings, and the Settings tab carries a badge with the number of Macs that are not connected or have setup checks open. Settings holds, in order: the owner from Tailscale (photo, name, login), the selected Mac's open setup checks (shown only when one is not green), Machines (Oasis Macs; each opens its Mac page: connection, Workspace Home, power, status, setup checks, agent apps and CLIs, tools, Forget), agent quotas inline with the over-80% warning above them (5-hour and weekly per plan, Claude and Antigravity; the Usage pane stays for other entry points), GitHub inline (each Mac's gh accounts, tap to switch the active one; signing in and out stays on the Mac; merge method, delete branch), signed-in devices (the owner's tailnet nodes), App (appearance, haptics, push notifications shown off until push ships with the Inbox, About), and Sign out with a confirmation. The Inbox composer rests on the tab bar and rides above the keyboard, which covers the tab bar. A pushed thread hides the tab bar. The header centre shows the current workspace, with a status dot when its Mac is not connected; a tap opens a switcher sheet that groups workspaces by Mac (a label per Mac when there is more than one), with unread counts, New workspace and Archived workspaces. The slide-out sidebar goes. Thread view is a pushed screen with back and a "more" glass circle.

**Machine lane (TUI only):** today's Home, MacReadiness and Machines content; agents installed and signed in (from `worker_clis`); GitHub; workspaces with unread counts; New workspace (today's NewWorkspace flow); push notifications row shown off. The iOS app dropped this tab: its parts moved to Settings and the workspace switcher (see Navigation).

**Workspace lane:** on iOS, chips pick a repo: All, then each repo (a single-repo workspace shows its repo page directly). A repo page holds status, Browse files, Commit graph, Fetch and Pull, local checks, pull requests and branches; a single-repo page adds Open terminal. All lists the repos, then Browse files and Open terminal for the workspace folder. The ⋯ menu holds Open in Claude or Antigravity (when the app is on the Mac; never Codex), Workspace settings, and Open on GitHub (or Attach GitHub repo). Workspace settings holds location, repos, **Agents** (one toggle per agent, "Agents you can tag", and the two pre-approved toggles; both send `workspace.update`), then Archive and Delete. The TUI keeps its Repos, Git, Files, Terminal and Agents sub-tabs.

**Inbox lane:** filters All, Unread, Done. Rows: agent avatar, agent name and time, the ask (first line), the reply snippet or "<Agent> is on it" or "Sent", unread dot. Empty state in Bitter. The composer bar sits at the bottom: typing `@` lists enabled agents; picking one shows a chip; send calls `inbox.send`.

**Thread view:** owner bubbles; for each agent reply a "<Agent> worked 14 min" line, then the Markdown reply card; "<Agent> is on it. You get one reply when it is done." while working. Reply bar, or "Done · Reopen" when done. Opening the thread sends `inbox.read`. More menu: Mark done, Reply in a new session, Forward to another agent (picker of other enabled agents), Session details (sheet from `inbox.session`: agent, session id, runs, outcomes, denials, `resume_command` to copy).

**Markdown:** extend `FilePreviewMarkdown.swift`, do not fork it. It already parses headings, lists, task lists, tables, code, quotes and rules; images become alt text today. Add `MdBlock.images([MdImage])` for lines of `![alt](src)`, keep it Foundation-only. Move `MdBlockView` and `MdTable` out of `FilePreviewViews.swift` into a shared `MarkdownView.swift`, with an image resolver so file preview keeps alt text and replies load `oasis-blob:` images. PR links render as a link chip.

**Images:** `Live/Blobs.swift` fetches with `blob.read` in chunks and caches by sha256 on disk (immutable). Tapping opens `ImageViewer.swift`: full screen, pinch zoom, double-tap zoom, swipe between the reply's images, swipe down to close.

**Create (13):** `ios-next/Sources/{Lanes.swift,MachineLane.swift,WorkspaceLane.swift,Agents.swift,Inbox.swift,InboxThread.swift,Composer.swift,MarkdownView.swift,ImageViewer.swift,InboxFixtures.swift}`, `ios-next/Sources/Live/Blobs.swift`, `ios-next/Tests/{MarkdownTests.swift,InboxProjectionTests.swift}`.

**Change (15):** `ios-next/Sources/{App.swift,Home.swift,Model.swift,Workspace.swift,FilePreviewMarkdown.swift,FilePreviewViews.swift}`, `ios-next/Sources/Live/{LiveSync,Projection,Wire,DiskCache}.swift`, `ios-next/project.yml` (add `OasisNextTests` unit target), `ios-next/README.md`, `scripts/verify.sh`, `docs/connection-and-cache.md`, `AGENTS.md` (ios-next build line).

**Fake first:** `InboxFixtures.swift` (DEBUG only, launch arg `-inboxFixtures 1`) loads the prototype's threads from `~/Scratch/oasis/oasis-prototype-v3.html` as typed values, so all screens build before Lane D lands. It must not ship in Release.

**Test plan:** `MarkdownTests` (images block, task items, tables, links, alt-text fallback in file preview); `InboxProjectionTests` (thread and message JSON to models, unread counts per workspace). Then the simulator flow of section 2 item 9 against the dev daemon with `OASIS_FAKE_AGENTS=1`; screenshots in the PR. Fonts, tokens, Iconoir and Liquid Glass follow `AGENTS.md` and the `design-system` skill.

**verify.sh change:** `--full` adds, when `xcodebuild` exists: `cd ios-next && xcodegen generate && xcodebuild test -project OasisNext.xcodeproj -scheme OasisNext -destination 'platform=iOS Simulator,name=<first available iPhone>' -quiet`. `--fast` stays daemon-only. Gates: daemon code by `--fast` and `--full`; ios-next by `--full`.

### Lane T: TUI parity (later)

Inbox screen, thread view, compose with agent pick, reply, done, reopen, forward, session details. Files: `daemon/src/tui/{Inbox.tsx,Thread.tsx,inbox.test.tsx}`, `tui/{App.tsx,client.ts}`, `daemon/tui.md`. Starts after Lane D merges.

## 8. Dev and test setup

The branch daemon runs beside the installed one. It never writes `~/.oasis`.

- **Seed once:** `scripts/dev-daemon.sh seed`. It creates `~/.oasis-dev/data`, copies the live DB with `sqlite3 ~/.oasis/data/oasis.db ".backup ~/.oasis-dev/data/oasis.db"` (consistent under WAL; a read-only seed of dev from prod data, exception 1), writes `~/.oasis-dev/machine.json` with host `<LocalHostName>-dev`, and mints a loopback token with `scripts/dev-token.ts` (`issueToken(store, "dev-simulator")`) into `~/.oasis-dev/dev-token` (0600). Re-seed any time; it replaces the dev DB.
- **Run:** `scripts/dev-daemon.sh run [--fake]` runs, from `daemon/`:
  `OASIS_HOME=~/.oasis-dev OASIS_USER_HOME=$HOME OASIS_WORKSPACES=$HOME/Workspaces OASIS_PORT=7879 OASIS_DEV=1 [OASIS_FAKE_AGENTS=1] npx tsx src/cli/main.ts start --foreground`.
  `OASIS_USER_HOME=$HOME` is required: without it the home becomes `~/.oasis-dev/home`, so agent sign-in and quota probes look in the wrong place. `OASIS_DEV=1` binds loopback only and skips Bonjour, so the real phone never sees it.
- **Never** run `autostart`, `update` or `setup` with these variables: they touch the real LaunchAgent and `~/.local/bin`.
- **Simulator:** `xcrun simctl launch booted dev.oasis.next -connectHost 127.0.0.1:7879 -connectToken "$(cat ~/.oasis-dev/dev-token)"`. `Model.swift` already reads `connectHost` and `connectToken`; `DiskCache` keeps an explicit port.
- **Workspace folders are shared** with the installed daemon. Fake agents write nothing. Real agent checks use a throwaway workspace (`~/Workspaces/oasis-e2e`, registered as a folder workspace in the dev DB only).
- **Unit tests** use temp dirs and port 0, never `~/.oasis-dev`.

## 9. Print-mode risks and mitigations

| Risk | Mitigation |
|---|---|
| agy lost output or hangs in print mode (antigravity-cli #76, #318) | D0 picks pipe or PTY by measurement; hard cap; synthesis; if agy stays unreliable, its toggle defaults off with an "experimental" note |
| No TTY: a tool waits for input | stdin `/dev/null`; `GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`; hard cap ends it with a note |
| Exit code 2 when the agent asks a question | exit 2 with result text becomes a `question`, so the owner can answer and resume |
| Silent denials (Claude `permission_denials`, agy stderr soft-deny) | parsed per run; one system note names the tools and says to allow them in the workspace's agent settings |
| Run ends without calling `reply` or `ask` | reply synthesized from the final result text; else a system note; thread never stays `working` |
| Agent keeps working after `reply` or `ask` | grace wait, then SIGTERM, then SIGKILL |
| Bad or expired resume id | `resume_failed`, one fresh retry with the transcript brief and a note |
| Token leak through process args | token only in a 0600 config file, deleted and revoked at run end |
| Two runs in one folder fight over git | agent-kit skills use worktrees; max 4 runs per Mac; noted, not enforced in M1 |

## 10. Defaults taken (no blocking questions)

1. Pre-approved actions are brief instructions only. Enforcement through agent settings files is later.
2. A message sent while a run is active waits and starts the next turn.
3. Mark done on a working thread stops the run.
4. If D0 shows agy unreliable in both pipe and PTY modes, agy ships disabled by default; Claude alone meets item 8 and the owner is told.

## 11. Build order (owner, 2026-12-03)

Three feature lanes plus the periphery. Each is built in the TUI first, for quick buildout and a testable daemon, then in the iOS app (`ios-next/`).

| Lane | TUI (first) | iOS (after) |
|---|---|---|
| Machine | `tui/Machine.tsx`: Mac status, agents installed and signed in, GitHub, workspaces with unread counts, new workspace | Machine lane |
| Workspace | `tui/Workspaces.tsx` and new sub-screens: repos, git log graph, files, terminal hint, Agents section once Lane D lands | Workspace lane |
| Inbox | `tui/Inbox.tsx`, `tui/Thread.tsx`: list with filters, compose with agent pick, thread with Markdown and attachment names, reply, done, reopen, forward, session details | Inbox lane |
| Periphery | `tui/Setup.tsx` (onboarding), `tui/Settings.tsx`, pairing | Onboarding, settings, pairing |

The TUI shell (`tui/App.tsx`) switches lanes with `1` `2` `3` and `s` for Settings, keeps a current workspace (picked with `w`), and shows the lane name and workspace in a header line. Lane components: `MachineLane`, `WorkspaceLane({ workspace })`, `InboxLane({ workspace })`.

Lane D (daemon) runs alongside. The Inbox lane and the Workspace Agents section start when Lane D merges into `feat/three-lanes`.
