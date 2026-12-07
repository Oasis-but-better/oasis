# CONTEXT.md — daemon

The `oasis` CLI and the daemon the iPhone app connects to. Run `../scripts/verify.sh --full` from the repo root.

| Path | What |
|---|---|
| `README.md` | CLI commands, state files, architecture |
| `package.json`, `tsconfig.json`, `vitest.config.ts` | ESM Node >=25 package (`ws`, `yaml`) |
| `scripts/skills-link.sh` | The skills linker `oasis skills` runs |
| `src/cli/` | Commands: `main.ts`, `setup.ts`, `doctor.ts`, `updateCmd.ts`, `skillsCmd.ts`, `workspaceCmd.ts`, `hosts.ts`, `power.ts`; support: `config.ts`, `paths.ts`, `checks.ts`, `launchd.ts`, `trust.ts`, `runner.ts`, `update.ts`, `slots.ts`; daemon control: `daemonctl.ts`, `logs.ts`, `pair.ts`, `qr.ts`, `tailnetStep.ts` |
| `src/contract/` | Wire schema (`common.ts`, `entities.ts`, `commands.ts`, `frames.ts`, `guards.ts`) |
| `src/store/` | `Store` (`node:sqlite`, WAL), migrations, command de-dup, secret redaction |
| `src/daemon/` | Orchestrator (`daemon.ts`), settings and read handlers (`handlers.ts`), readiness, keep-awake, machine status, CLI probes (`workerStatus.ts`), gh accounts and switch |
| `src/workspace/` | `WorkspaceManager`, `workspace.*` and `repo.*` handlers, `FileReader`, `local.ts` (clone or fork, local-work check for the CLI) |
| `src/github/` | `GitHub` (`gh.ts`), `git.ts`, `RepoReader`, PR and repo handlers, `status.ts` (`workspace.status`) |
| `src/server/` | `createServer` WebSocket server, `tailnet.ts`, `bonjour.ts`, `snapshot.ts`, `pairing.ts` |
| `src/skills/` | Checks the skills install for the daemon's readiness |
