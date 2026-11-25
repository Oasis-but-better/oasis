# Build plan

How to build the daemon, and wire the app to it, with many agents working at once. The specs are [README.md](README.md), [agent-loop.md](agent-loop.md), [workers.md](workers.md) and [../docs/](../docs/README.md).

## Shape

One phase runs alone first, because it fixes the shared types and interfaces. After that, eight streams run in parallel, each in its own folder, each with its own tests. Integration milestones join them.

```
Phase 0  foundation (1 agent)
   │
   ├── A  oasis CLI, install, onboarding, update
   ├── B  server, protocol, pairing
   ├── C  lead agent loop
   ├── D  lead tools, web, browser
   ├── E  workers and adapters
   ├── F  workspaces, git, GitHub
   ├── G  dictation
   └── H  iOS client (real store)
         │
   M1 → M2 → M3 → M4  integration milestones
```

## Phase 0: foundation

One agent, done before anything else starts. Target: about one day.

- `daemon/` package: TypeScript, Node 25, `vitest`, `tsx`, strict mode. Pinned `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core`.
- **Types from the contract:** every event, frame and command in `docs/` as TypeScript types in `src/contract/`. These are the single source both sides follow.
- **Event store:** SQLite schema (`events`, `workspaces`, `repos`, `tasks`, `prs`, `plans`, `commands`, `tokens`, `usage`, `limits`, `settings`), append and read APIs, and one `transaction()` that writes a command id, its events and its state change together.
- **Interfaces, empty bodies:** `WorkerAdapter`, `LeadTool`, `CommandHandler`, `LimitReader`, `Clock`, `Bus` (in-process events between modules).
- **Fake provider** for pi-ai that replays recorded responses, and a fake worker CLI that replays recorded streams.
- `scripts/verify.sh` with `--fast` (typecheck and unit tests) and `--full` (adds golden and integration tests).
- Folder map in `daemon/CONTEXT.md`.

## Parallel streams

Each stream owns its folder under `daemon/src/`. It touches nothing outside it except by the Phase 0 interfaces. Each ends with `scripts/verify.sh --full` passing and a verifier pass.

| Stream | Owns | Builds | Needs at start |
|---|---|---|---|
| **A** CLI | `cli/`, `install.sh` | `oasis` command; terminal onboarding (checks Node, `gh`, Tailscale, each CLI's login, Docker; Keychain keys; pairing; autostart); launchd agent writer; two-slot `oasis update`; `oasis logs`, `usage`, `browser`, `pair` | Phase 0 |
| **B** Server | `server/` | WebSocket on loopback and the Tailscale IP (the tailnet is the login); `hello`, `snapshot`, replay, live `event` and `state` frames; command routing with id de-duplication; pairing codes and hashed tokens; attachment upload | Phase 0 |
| **C** Lead loop | `agent/` | Request builder from log and database; pi-agent-core turn loop; pausing tools; `steer` for mid-turn messages; crash recovery; compaction (size, 1-hour idle, by hand); system prompt layers and pushback; usage records, DeepSeek peak and off-peak pricing, balance poller; retries then stop | Phase 0, fake provider |
| **D** Lead tools | `tools/` | Repo read tools and the read-only `Bash` allowlist; `oasis.*` tools as thin calls into E and F; SearXNG search; Readability fetch; headful Playwright browser with the persistent Chrome profile | Phase 0 |
| **E** Workers | `workers/` | Worktrees; task state machine; Claude Code, Codex and Antigravity adapters with golden tests from recorded streams; checks and 3 retries; approvals (Allow once runs the command); handoff; plan-limit readers; 3-slot scheduler | Phase 0, fake worker CLI |
| **F** Workspaces and GitHub | `workspace/`, `github/` | Create from GitHub repos, a new repo or a folder; add and remove repos; archive, restore, delete with the unpushed-work check; PR open, update, merge with method, close; auto-rebase after merge; diffs | Phase 0 |
| **G** Dictation | `dictation/` | Port of `groq-voice/src/pool.js`; streamed drafts about every 1.5 s and a final text; vocabulary hint from the workspace | Phase 0 |
| **H** iOS client | `ios/` | A real store behind the existing views: WebSocket client, snapshot and event reducer, cache (200 MB), outbox with command ids, link states, real pairing screens. Plus the 7 app changes in agent-loop.md (usage card, lead line, agent picker, context limit, memory card, Antigravity limits, API keys and balances). The mock store stays as a demo mode | `src/contract/` types (mirrored in Swift) |

## Integration milestones

| Milestone | Proves | Needs |
|---|---|---|
| **M1** | Pair the iPhone with mac-mini, open a workspace, send a message, watch the lead's reply stream in | A (setup, start), B, C, H (pairing, chat), F (create from a folder) |
| **M2** | The lead proposes a plan, Start runs a worker in a worktree, the card and transcript update live, checks run | M1, D (`oasis.*` tools), E (one adapter first: Claude Code) |
| **M3** | A PR opens; merge, close, request changes and handoff work; a blocked command reaches the approval card and Allow once runs it | M2, E (all three adapters), F (GitHub) |
| **M4** | Dictation, attachments, web search and the browser, plan limits and the usage card, compaction, `oasis update` | M3, D (web), G, H (all app changes) |

M1 is the first moment the whole system runs. It needs only part of five streams, so those streams build their M1 slice first.

## Expect to rework the chat and transcript

The app's agent chat and task transcript were designed on mock data. No real lead or worker session has run against them yet, so they may not match what real sessions look like.

- Stream C records real lead sessions (DeepSeek) to `daemon/src/testing/fixtures/recorded/` as soon as a turn runs.
- Stream E records real worker sessions from each vendor to the same folder.
- After M2, replay the recorded sessions in the app and compare them with the mock. Expect changes to the lead chat, the worker card, the task transcript and the ask and approval back-and-forth.
- Until that review, keep the projection rules in `docs/session-projection.md` open to change. Do not polish those screens before it.

## Checks still to run during the build

Each belongs to the stream named. None blocks starting.

| Check | Stream |
|---|---|
| A live `GET /user/balance` against DeepSeek (this session's attempt was blocked; the shape is from the docs) | C |
| Claude Code's sandbox settings key, and the shape of `permission_denials` when the sandbox refuses a command | E |
| Each CLI's flag or setting for a context limit | E |
| Codex `rate_limits` on a paid plan (only a free plan has been seen) | E |
| Google and other sign-ins in the dedicated Chrome for Testing | D |
| Tailnet listener: `whois` owner check, tokenless `hello`, peers in the snapshot (`server/tailnet.ts`) | B |
| Headful Chrome from a launchd agent on a Mac Mini with no monitor | D |
| DeepSeek's thinking and replay fields through pi-ai | C |
| Real recorded sessions replayed in the app, chat and transcript reworked to match | C, E, H |

## How agents work here

- One agent per stream, in its own git worktree, on its own branch. Streams do not edit each other's folders.
- A change to `src/contract/` or `docs/` is made only in Phase 0 or by the orchestrator, then merged into every stream.
- Each stream: implementer (Sonnet) builds and tests; verifier (Opus) tries to break it against the spec. A failed verification escalates the model one step.
- Agents do not commit to `main`. The orchestrator merges each stream after its verification passes.

## Effort

Estimates assume agents doing the coding and you reviewing and testing on the iPhone.

| Part | Size (rough) | Agent time |
|---|---|---|
| Phase 0 | 1.5K lines | 1 day |
| A CLI | 1.5K | 2–3 days |
| B Server | 1.5K | 2–3 days |
| C Lead loop | 2K | 3–4 days |
| D Tools and browser | 1.5K | 2–3 days |
| E Workers | 3K | 4–5 days |
| F Workspaces and GitHub | 1.5K | 2–3 days |
| G Dictation | 0.5K | 1 day |
| H iOS client | 2.5K Swift | 3–4 days |

- **In parallel:** M1 in about 4 days. All flows real (M4) in about 2 to 3 weeks, because integration and testing on the phone are the slow part, not writing code.
- **One agent at a time:** about 6 to 8 weeks.
- **Biggest risks:** vendor stream changes (golden tests catch them), wiring the app's real store without changing its UI, and the browser on a Mac with no monitor.
