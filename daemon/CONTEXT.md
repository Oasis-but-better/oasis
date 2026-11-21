# CONTEXT.md — daemon

Phase 0 foundation. Specs are the `.md` files here and `../docs/`. Run `../scripts/verify.sh --fast|--full` from the repo root.

| Path | What |
|---|---|
| `README.md`, `agent-loop.md`, `workers.md`, `build-plan.md` | Specs: brief and decisions, lead agent, workers, build plan |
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
| `src/testing/fixtures/` | One recording each: `lead-turn.json`, `worker-claude.ndjson` |
| `src/testing/fixtures/recorded/` | Real vendor streams, redacted: claude, codex, agy ACP, codex rollout limits; `*.events.json` golden snapshots |
| `src/testing/testing.test.ts` | Tests for both fakes |
| `src/server/server.ts` | Stream B: `createServer` (ws, 127.0.0.1): pair, hello, snapshot, replay, live frames, command routing and id de-dup, read commands via `ReadCommandReader`, attachment upload |
| `src/server/pairing.ts` | 6-digit pair codes (in store, hashed, 5 min, one use), token issue/hash, `listDevices`, `revokeDevice` (for the CLI) |
| `src/server/snapshot.ts` | `buildSnapshot` from store state tables; `MachineInfo`, default settings and usage |
| `src/server/server.test.ts` | Real-socket tests on an ephemeral port |
| `src/github/exec.ts` | `Runner` (injectable `gh`/`git` process runner), `execRunner`, `CommandError` |
| `src/github/git.ts` | Local git helpers: origin slug, default branch, worktrees, unpushed-work check |
| `src/github/gh.ts` | `GitHub` over `gh`: clone, create (private), PR open/update/merge/close/list/diff, repo default merge method; `parseDiff` |
| `src/github/rebase.ts` | `autoRebase`: rebase open task branches in their worktrees after a merge; optional `onConflict` callback |
| `src/github/handlers.ts` | `createPrHandlers`: `pr.merge`, `pr.close`, `pr.diff`; `SETTINGS_ID` |
| `src/github/testkit.ts` | Test only: bare remote, fake `gh`, store harness, `exec` (prepare then apply) |
| `src/github/github.test.ts` | Stream F tests for the GitHub layer and PR handlers |
| `src/workspace/manager.ts` | `WorkspaceManager`: folders under the root, clone, create, inspect folder, unpushed-work check |
| `src/workspace/handlers.ts` | `createWorkspaceHandlers`: `workspace.create/update/archive/restore/delete`, `repo.add/remove`; `WorkerControl` hook |
| `src/workspace/workspace.test.ts` | Stream F tests for workspace handlers (real temp git repos) |
| `src/workers/manager.ts` | Stream E: `WorkerManager`: task state machine, worktree per task, 3-slot scheduler, checks with retries, PR open/update, approvals, handoff |
| `src/workers/handlers.ts` | `createWorkerHandlers`: `approval.allow/deny`, `task.note/retry/stop`, `pr.request_changes` |
| `src/workers/claude.ts` `codex.ts` `antigravity.ts` | Vendor adapters and line mappers (Claude stream-json + sandbox settings; Codex exec + rollout limits; `agy acp` + `/usage` quota) |
| `src/workers/streamAdapter.ts` `process.ts` `channel.ts` `util.ts` `types.ts` | Shared adapter base, injectable process runner, event queue, raw log (redacted), types |
| `src/workers/scheduler.ts` `worktree.ts` | Slot and plan-limit picking (`LimitBook`); worktree and commit helpers |
| `src/workers/index.ts` | Re-exports of the stream |
| `src/workers/*.test.ts`, `fakeAcpAgent.mjs` | Golden, mapper, adapter, scheduler and manager tests; fake `agy acp` server |
| `src/cli/` `agent/` `tools/` `dictation/` | Empty stubs, one per build stream (A, C, D, G) |
