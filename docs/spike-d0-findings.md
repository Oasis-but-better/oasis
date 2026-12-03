# Spike D0 findings

Run on 2026-12-03 on the owner's Mac, in a throwaway git repo, with tiny prompts. The lead moves this into the PR body.

**Versions:** Claude Code 2.1.302, agy 1.5.23.

**agy print mode, pipe versus PTY** ("Reply with exactly: pong", stdin `/dev/null`, `--output-format stream-json`, 90 s cap)

| Mode | OK | Empty | Truncated (no `result` line) | Hung |
|---|---|---|---|---|
| pipe | 20 | 0 | 0 | 0 |
| PTY (`script -q /dev/null agy ...`) | 20 | 0 | 0 | 0 |

**Chosen mode: pipe.** No PTY, so `terminal/pty.ts` is unchanged. A plain prompt is the easy case: a long run with many tools was not measured here. The hard cap, synthesis and the system note still guard it.

**agy flags that work**
- `agy --output-format stream-json -p=<prompt>`. The prompt must be attached with `=`: `-p "..."` followed by a flag takes the flag as the prompt.
- Resume: `--conversation <id>`. A resumed run prints no `init` line; the id is on every `step_update` and on `result`. A bad id gives `result.status: "ERROR"`, `error: conversation "<id>" not found`, exit 1.
- Final answer: the `result` line, `response`. Denied tools: `result.denied_actions: [{ action, display_name }]` plus a stderr line "no output produced ... auto-denied", and an empty `response`.
- MCP: `--settings` rejects `mcpServers` (and `mcp`, `mcp_servers`). Servers are registered once with `agy mcp add <name> <cmd> -- <args>` (global config, stdio). The server process inherits the environment of the agy process, so per-run values travel as env (`OASIS_RUN_CONFIG`, a path to the 0600 run config; the token is never in argv or env).
- A print-mode MCP call needs an allow rule: `--settings '{"permissions":{"allow":["mcp(<server>/<tool>)"]}}'` works per session.
- The daemon registers `oasis` (dev daemon: `oasis-dev`) on first use and replaces it when the command changes.

**Claude flags that work**
- `claude -p --output-format stream-json --verbose --mcp-config <file> --allowedTools mcp__oasis__reply,mcp__oasis__ask,mcp__oasis__search_mail --append-system-prompt <rules> [--resume <id>] -- <prompt>`. `--` is needed: `--allowedTools` and `--mcp-config` are variadic and would take the prompt.
- Session id: the `system/init` line. A bad `--resume` id prints one `result` line with `is_error: true`, an empty `result` and the reason in `errors`, and exits 1. No `init` line appears, which is how the runner tells `resume_failed`.
- `result.permission_denials[].tool_name` names denied tools. In the owner's `auto` permission mode a `Write` inside the workspace was not denied; the real denial fixture is synthetic (a real `result` line with two denials added).
- After `ask` the agent ends its own turn and exits 0 with a short final text.

**Real runs through the dev daemon (item 8)**
- Claude: thread replied through the MCP `reply` tool in about 19 s. Ask, then owner answer: same vendor session resumed.
- Antigravity: thread replied through the MCP `reply` tool in about 14 s.

**Fixtures:** `daemon/src/agents/fixtures/*.ndjson`: plain answer, resume, bad resume, MCP reply, ask then stop, resume after ask, denial (Claude synthetic, agy real), MCP tool error. Scrubbed: home path, hook output, tool lists, ids of requests, emails and tokens.

**Side effect on this Mac:** the 40+ spike runs left agy conversations in `~/.gemini/antigravity-cli`. Real runs registered the MCP server `oasis-dev` in agy's global config; it was removed afterwards (`agy mcp remove oasis-dev`).
