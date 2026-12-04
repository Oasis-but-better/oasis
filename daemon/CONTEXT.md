# CONTEXT.md — daemon

Workspace manager daemon and Ink TUI. Run `../scripts/verify.sh --full` from the repo root.

| Path | What |
|---|---|
| `README.md`, `tui.md` | Daemon architecture, readiness checks, and Ink TUI reference |
| `package.json`, `tsconfig.json`, `vitest.config.ts` | ESM Node >=25 package (`ink`, `react`, `ws`, `yaml`, `@modelcontextprotocol/sdk`, `zod`) |
| `src/contract/` | Wire schema (`common.ts`, `entities.ts`, `commands.ts`, `frames.ts`, `guards.ts`) |
| `src/store/` | `Store` (`node:sqlite`, WAL), migrations, command de-dup, secret redaction |
| `src/daemon/` | Orchestrator (`daemon.ts`), settings & handlers (`handlers.ts`), readiness checks, keep-awake, CLI probes (`workerStatus.ts`, `claudeUsage.ts`), gh accounts and switch (`githubLogin.ts`, `githubAuth.ts`) |
| `src/workspace/` | `WorkspaceManager` (`manager.ts`), handlers (`workspace.*`, `repo.add/remove/attach_github`), `FileReader` (`fs.browse`, `fs.list`, `fs.read`) |
| `src/github/` | `GitHub` (`gh.ts`), `git.ts`, `RepoReader` (`repo.overview`, `repo.prs`, `pr.view`, `repo.graph`, `repo.commit`, `github.repos`), `createPrHandlers`, handover git plumbing (`handoff.ts`: save, receive, `workspace.status`) and its handlers (`createHandoffHandlers`) |
| `src/server/` | `createServer` WebSocket server, `tailnet.ts` (`whois`, `peers`, `identity`), `bonjour.ts`, `snapshot.ts`, `pairing.ts` |
| `src/terminal/` | `TerminalManager` (phone shells: access checks, scrollback, backpressure, limits), `pty.ts` (lazy `node-pty`) |
| `src/inbox/` | Threads, messages, attachments, runs (`store.ts`), `inbox.*` (incl. `handoff_note`, `handed_over`) and `agent.*` handlers and readers (`handlers.ts`), content-addressed blobs and attachment checks (`blobs.ts`), `testkit.ts` |
| `src/agents/` | Print-mode agent runner (`runner.ts`), adapters (`claude.ts`, `agy.ts`, `fake.ts`), streaming spawner (`spawn.ts`), brief (`brief.ts`), recorded fixtures (`fixtures/`) |
| `src/mcp/` | `oasis mcp-mail` MCP server (`reply`, `ask`, `search_mail`) |
| `src/cli/` | `oasis` CLI subcommands (`main.ts` incl. `mcp-mail`, `daemonctl.ts`, `onboarding.ts`, `pair.ts`, `qr.ts`, `tailnetStep.ts`, `launchd.ts`, `update.ts`, `logs.ts`, `terminal.ts`) |
| `src/tui/` | Ink terminal UI (`App.tsx`, `Setup.tsx`, `Workspaces.tsx`, `Settings.tsx`, `client.ts`, `services.ts`) |
| `src/skills/` | Checks `agent-kit` skill install (`~/.agents/skills`) |
