# M3: a thread reads like an email thread

Owner, 2026-12-05: "rework how our messages look … need to look like email thread, not chat bubbles … markdown rendered like agent messages … I don't want to see how long Antigravity worked, that can be a nested detail … Antigravity and Claude can reuse their icons instead of A and C, and the time when they replied … the thread is shown as Antigravity for oasis on MacBook Pro but would better be shown as what is discussed in the thread."

Findings from the dogfood run (thread `0c7cbeb3`, 2026-12-04) are named U1–U9 below.

## 1. What a thread looks like (both clients)

- **Subject first.** The thread's title (its first line) is the subject. It is shown in full at the top of the thread, wrapped, never cut. Under it, one quiet line: `<workspace> · <Mac>` (the Mac only with several Macs paired). The agent name is no longer the thread's title.
- **Entries, not bubbles.** Every message, yours or the agent's, is one entry in a single column: a sender line, then the body. A hairline separates entries. No bubbles, no cards, no right-aligned messages.
- **Sender line.** Avatar, sender and recipient as in an email ("You to Antigravity", "Antigravity to you"), and the time it was sent, on the right.
- **Collapsed like Gmail.** Only the newest message is open. Older ones show the sender line and one line of the body inside the margins, faded at the right edge (no ellipsis). Tap the sender line to open or close one.
- **Sticky subject and place.** `<workspace> · <Mac>` sits in the header; the subject (19 pt, up to 3 lines) stays pinned under it while the messages scroll. The subject is the first line of your first message, cut to 200 characters by the daemon (`titleOf`); no model writes it.
  - Agents: their brand icon (Claude, Antigravity), tinted in the agent colour on a soft circle. No letters.
  - You: your Tailscale profile picture, else your initial. Name "You".
- **Bodies are Markdown, both ways (U1).** Your messages render with the same Markdown renderer as agent replies: headings, lists, bold, code, links, tables.
- **No "worked N min" in the thread (U3).** How long a run took moves into Session details (section 3). A question from the agent keeps its "Question" tag on the sender line.
- **While the agent works (U2).** The last entry is a quiet working line: "<Agent> is working", and under it the latest activity if there is one (section 2), for example "Editing daemon/src/github/handoff.ts". No elapsed time.
- **Handover links** ("Handed over from/to <Mac>") stay, as quiet lines at the top and bottom.
- **Opens at the newest entry (U9).** A thread opens scrolled to its last entry, also when the messages are long.

## 2. Live activity (U2), contract

A thread gains an optional field:

```ts
activity?: { text: string; at: string }   // only while status is queued or running
```

- The daemon sets it from the agent's stream while a run is active, at most once a second, and clears it when the run ends.
- Antigravity: `step_update` with `step_type: "tool"`: `tool_name` plus the main parameter (`Path`, `CommandLine`, `Query`). Claude: an `assistant` message with a `tool_use` block: `name` plus `input.file_path`, `input.command` (first line, max 80 chars) or `input.pattern`.
- The text is short and human: "Reading README.md", "Editing src/github/handoff.ts", "Running npx vitest run", "Searching for ignoredClash". Paths are shown relative to the workspace folder. Unknown tools: "Using <tool>". Oasis MCP tools (`reply`, `ask`, `search_mail`) set no activity.
- It travels on the existing thread entity events; no new command. `docs/protocol.md` documents the field.

## 3. Session details (U3, U4)

Each run row shows its outcome, start time and "Worked <duration>" (from `started_at` and `ended_at`, or `worked_ms`). Nothing else changes.

## 4. Inbox list

- The row avatar uses the brand icon (as in section 1).
- U5 (TUI): the agent and workspace in a row are separated by " · ", never run together ("Antigravityoasis").
- U7: a preview ends at a word boundary, never mid-word. The daemon's `leadPreviewOf` and `previewOf` cut at the last space before the limit. No ellipsis is added (design rule: no ellipsis in UI text).
- U8: older handover threads keep backticks in their title. A daemon migration strips the backticks from titles that start with "Handed over from ".

## 4b. Inbox composer

At rest the Inbox composer is one line. The workspace chip shows while you write: focused, an agent picked, or text typed.

## 5. TUI header and compose target (U6)

- TUI: in the Inbox lane, the header names the open thread's workspace, not the selected one.
- iOS: opening a thread makes its workspace the compose target, so the compose chip follows what you just read.

## 6. Split

Two halves, on separate files so they can be built at the same time.

**Half A, iOS (lead):** `ios/Sources/InboxThread.swift`, `Agents.swift` (brand-icon avatar), `Inbox.swift` (row avatar, `activity` model and mapping), `Live/Projection.swift`, `App.swift` (compose target on open), `InboxFixtures.swift` (a fixture thread with long Markdown in both directions and a running thread with activity), tests in `ios/Tests/`.

**Half B, daemon and TUI (Antigravity):** `daemon/src/contract/inbox.ts` (`activity`), the run/agent pipeline that reads the stream (`daemon/src/agents/*`, `daemon/src/inbox/*`), `daemon/src/inbox/status.ts` (word-boundary previews), `daemon/src/store/schema.ts` (migration for U8), `daemon/src/tui/Thread.tsx`, `daemon/src/tui/Inbox*.tsx` or the row component, `daemon/src/tui/App.tsx` (U6 header), `docs/protocol.md`, `daemon/README.md`.
- The TUI mirrors section 1 in a terminal: subject at the top with `<workspace> · <Mac>` under it; each entry a sender line ("You" or the agent name, then the time), then the body rendered with the existing `Markdown` component for both senders; a dim rule between entries; no "worked" line (the `i` session view shows it); the working line shows `activity`.

## 7. Done when

- Both clients show the dogfood thread `0c7cbeb3` as section 1 describes (checked on the sim and in the TUI against the dev daemon on 7879).
- A running Antigravity thread shows live activity in both clients.
- Tests: activity mapping for both agents (from the ndjson fixtures), throttling and clearing; preview word boundary; the U8 migration; TUI frames for the thread view; iOS fixture snapshot checks where the project has them.
- `./scripts/verify.sh --full` prints `VERIFY PASS`.
