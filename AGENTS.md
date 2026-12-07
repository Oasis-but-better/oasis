# AGENTS.md

Oasis: a CLI that sets up one Mac (tools, power policy, updates, skills links, workspaces and the agents' remote-control hosts), a daemon the iPhone app connects to, and that app. It runs no agents. Read [README.md](README.md) first, then the folder you work in.

## Layout

- `daemon/` — the CLI (`oasis`) and the daemon, TypeScript on Node 25. [daemon/README.md](daemon/README.md)
- `ios/` — the iPhone app. [ios/README.md](ios/README.md)
- `docs/` — the daemon–app contract and specs. [docs/README.md](docs/README.md)
- `install.sh` — builds the CLI and writes the `oasis` shim.

## Rules

- Do not commit, push or branch unless the user asks.
- `docs/protocol.md` is the contract. A change to an event, command or link behavior updates the doc in the same change.
- Every external program (`brew`, `gh`, `git`, `launchctl`, `pmset`, `claude`, `agy`) goes through the `Runner` in `daemon/src/cli/runner.ts`. Tests use a fake runner and a temp HOME. Never run real `pmset`, `sudo`, `launchctl`, `brew` or `gh repo clone` in a test, and never edit the real `~/.claude.json` or `~/.gemini`.
- A change to a command or to the config file updates `README.md` and `daemon/README.md` in the same change.
- Never commit credentials. Sign-ins for GitHub, Claude and Antigravity belong to the owner; the CLI prints the login command and never signs in.
- Skills come from `Oasis-but-better/skills` (`~/skills`). `oasis skills` is the linker; the repo no longer carries its own installer.

## Verify

```sh
scripts/verify.sh --fast   # typecheck + tests
scripts/verify.sh --full   # also builds and tests the iOS app; prints VERIFY PASS or VERIFY FAIL
```
