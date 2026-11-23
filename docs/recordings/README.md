# Recorded sessions

Real session logs from the first live run (2026-11-22), exported from `~/.oasis/data/oasis.db` with the home folder replaced by `/Users/you`. Each line is one `LogEvent` as the daemon sends it (`docs/protocol.md`). Use them to replay the lead chat and the worker transcripts in the app (check C10), in place of the mock data the screens were designed on.

| File | Session | What happens |
|---|---|---|
| `agent-pebble.jsonl` | `agent:pebble` | Lead on Claude Opus 5.5 (subscription). Plans a pebble-swift change (plan v1, then a revised v2), starts an Antigravity worker, asks for an approval, reviews PR #8, sends the worker back for screenshots, reports the PR ready without offering to merge. |
| `worker-1.jsonl` | `worker:1` | Antigravity worker over ACP: merges PR #7's branch, edits SwiftUI, builds in the simulator, takes screenshots, writes `.oasis-pr/body.md`. Includes an approval wait, a stale background-build stop, and the PR description pass. Events before 16:23Z use the older result summary ("Created At: …"). |
| `agent-sandbox.jsonl` | `agent:sandbox` | Lead runs a two-task smoke plan in a local repo with no remote. Shows the old global task-id clash ("task 1 already exists") and the retry after the fix. |
| `worker-2.jsonl` | `worker:2` | Codex worker: adds `codex.txt`, writes `.oasis-pr/body.md`, check passes, reviewed branch opened. |
| `worker-3.jsonl` | `worker:3` | Claude Code worker: adds `hello.txt`, same flow. |

Secrets: the daemon redacts at write; a scan found only a masked `gho_****` from `gh auth status`. Re-scan before adding a new recording.
