# M4: plain, visual replies and hand-over by @mention

Owner, 2026-12-05: replies are "too technical … less technical, more visual … attach images and evidence like a PR … simple standalone HTML artifacts, charts or graphs". And: "a thread is not exclusively towards one agent … tag other agents midway and hand over the work".

Decisions (owner, 2026-12-05):
- **Hand-over, not fan-out.** One agent works a thread at a time. @mentioning another agent in a reply hands the thread to it.
- **The reply skill lives in agent-kit**, like every skill the owner keeps. The daemon only points agents to it.
- **HTML pages show inline and zoomable**, like an image, in one carousel with the thread's other images.
- **Charts use the `dataviz` method** (one palette, light and dark, accessible), written into the agent-kit skill so every harness follows it.

## 1. The reply skill (agent-kit, `oasis-reply`)

A short skill every agent reads before its final `reply` or `ask` call through Oasis.
- **Audience:** the owner on a phone, not at the Mac. Lead with the outcome in one line. Plain words; no file paths, function names or test counts unless they decide something. Technical detail goes in the PR, not the thread.
- **Shape:** at most ~120 words of text. A short title line, 2-5 bullets, one next step or question.
- **Visual first:** attach evidence the way a PR does (screenshots, short clips as GIF). When numbers or a comparison matter, attach one standalone HTML page with a chart instead of a table.
- **HTML pages:** one file, no network (no CDN, inline CSS and JS, inline SVG), light and dark via `prefers-color-scheme`, readable at 375 pt wide, design-system tokens. Charts follow the dataviz rules: right chart for the question, one accent series, direct labels, no chart junk.
- **Ask:** one question, with the options as a short list.
- Read by both Claude and Antigravity; harness-neutral.

The daemon's brief (`daemon/src/agents/brief.ts`) replaces its reply sentence with: use the `oasis-reply` skill for the final call; attach images and HTML pages from the workspace or the run's `out` folder.

## 2. HTML attachments in the thread (iOS)

The daemon already stores `.html` as `text/html`. The app:
- Shows an HTML attachment inline in the message, like an image: a card at the page's natural height (cap 480 pt), rendered in a locked-down `WKWebView` (no network, no navigation, JavaScript on, no access to other blobs).
- Tap opens the viewer. The viewer is one carousel over every image and HTML page in the thread, in message order; HTML pages pinch-zoom and scroll like images.
- In fixtures: one reply with a chart page.

## 3. Hand-over by @mention

- **Composer (iOS and TUI):** in a thread, the placeholder reads "Reply to Antigravity, or @ to hand over". Typing `@` lists the other agents enabled in the workspace. Picking one shows a chip "Hand over to Claude" and the send goes to that agent.
- **Contract:** `inbox.reply` gains `agent?: InboxAgent`. When it differs from the thread's agent: the agent must be enabled in the workspace (else `agent_not_enabled`); the thread's agent becomes the new one; a system note "Handed over to Claude" is added; the next run starts a fresh session whose brief includes the transcript so far, with each message labelled by its sender. A thread that is working refuses a hand-over (`thread_busy`).
- **Messages remember their agent:** `messages.agent` (migration 9), set on agent messages; old rows backfilled from `threads.agent`. Sender lines use it, so earlier Antigravity replies stay "Antigravity to you" after Claude takes over.
- **Inbox row and header** show the current agent. Forward stays as it is (a new thread).
- Two agents never run in one thread at once; nothing changes for running threads in other workspaces.

## 4. Split

**Agent-kit (lead):** `skills/oasis-reply/SKILL.md` through the `agent-kit` skill, own PR in Oasis-but-better/agent-kit; one row in the head's routing table.

**Half A, iOS (lead):** HTML card and web view, thread carousel, composer hand-over (placeholder, @ list, chip, `agent` on `inbox.reply`), sender line from `message.agent`, fixtures, tests.

**Half B, daemon and TUI (Antigravity):** `inbox.reply` `agent`, migration 9, transcript labels per message, brief text pointing to `oasis-reply`, the TUI composer placeholder and `@` hand-over, TUI sender lines from `message.agent`, `docs/protocol.md`, `daemon/README.md`, tests.

## 5. Done when

- A live Antigravity reply through Oasis follows the skill: one-line outcome, bullets, an image or HTML chart attached; checked on the sim.
- An HTML chart shows inline, zooms, and pages in the carousel with the thread's images.
- A live thread handed from Antigravity to Claude by @mention: the note shows, Claude answers with context, earlier replies keep their sender.
- `./scripts/verify.sh --full` prints `VERIFY PASS`.
