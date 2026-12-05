import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { Message, ServerFrame, Thread, Workspace } from "../contract/index.ts";
import { applyFrame, emptyState, type DaemonClient } from "./client.ts";
import { InboxLane } from "./Inbox.tsx";
import { App, unreadCounts } from "./App.tsx";
import type { Services } from "./services.ts";
import { Markdown } from "./markdown.tsx";
import { TypingContext } from "./ui.tsx";
import { WorkspaceLane } from "./workspace/Lane.tsx";

const shot = (name: string, frame: string | undefined) => {
  if (!process.env.OASIS_TUI_EVIDENCE) return;
  const dir = join(process.env.HOME ?? "", "Scratch/oasis/evidence-tui");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `${frame ?? ""}\n`);
};
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const DOWN = "\x1B[B";
const ENTER = "\r";
const ESC = "\x1B";

const ws: Workspace = { id: "pebble", name: "Pebble", folder: "/tmp/pebble", archived: false, repos: [] };
const now = new Date().toISOString();
const th = (id: string, over: Partial<Thread> = {}): Thread => ({
  id, workspace: "pebble", agent: "claude-code", title: `Ask ${id}`, status: "replied", done: false, unread: 0,
  last: { sender: "agent", kind: "reply", preview: `reply to ${id}`, at: now }, created_at: now, updated_at: now, ...over,
});
const msg = (thread: string, seq: number, over: Partial<Message> = {}): Message => ({
  id: `${thread}-m${seq}`, thread, seq, sender: "agent", kind: "reply", body: "hi", synthesized: false, attachments: [], created_at: now, ...over,
});

const REPLY = [
  "# Result",
  "",
  "- [x] tests pass",
  "- [ ] docs",
  "",
  "| File | Lines |",
  "|---|---|",
  "| a.ts | 12 |",
  "| longer-name.ts | 7 |",
  "",
  "```",
  "npm test",
  "```",
  "![shot](oasis-blob:abc)",
].join("\n");

function fake(threads: Thread[], messages: Record<string, Message[]> = {}) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const state = {
    ...emptyState(),
    workspaces: [ws],
    workerClis: [{ provider: "claude-code", installed: true }, { provider: "antigravity", installed: true }] as never,
    threads,
    messages,
  };
  const listeners = new Set<() => void>();
  const client = {
    state,
    closed: false,
    async command(cmd: string, args: Record<string, unknown>) {
      calls.push({ cmd, args });
      if (cmd === "inbox.session") {
        applyFrame(state, { type: "state", entity: "inbox_session", id: String(args.thread), value: {
          thread: threads[0]!, agent: "claude-code", vendor_session: "sess-1", folder: "/tmp/pebble", resume_command: "claude --resume sess-1",
          runs: [{
            id: "run12345xyz", state: "ended", outcome: "replied", exit_code: 0, denials: ["Bash(rm)"],
            started_at: "2026-12-05T00:00:00.000Z", ended_at: "2026-12-05T00:14:00.000Z",
          }],
        } } as ServerFrame);
        for (const l of listeners) l();
      }
      return { ok: true };
    },
    readInboxThreads: (w: string | undefined, f: string) => client.command("inbox.threads", { ...(w ? { workspace: w } : {}), filter: f }),
    readInboxThread: (t: string) => client.command("inbox.thread", { thread: t }),
    readInboxSession: (t: string) => client.command("inbox.session", { thread: t }),
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    emit: (f: ServerFrame) => {
      applyFrame(state, f);
      for (const l of listeners) l();
    },
  };
  return { client: client as unknown as DaemonClient & { emit: typeof client.emit }, calls };
}

const mount = (client: DaemonClient, ui = <InboxLane client={client} workspace={ws} />) => render(<TypingContext.Provider value={{ current: 0 }}>{ui}</TypingContext.Provider>);

describe("inbox list", () => {
  const threads = [
    th("a", { unread: 1, status: "replied" }),
    th("b", { status: "working", last: { sender: "owner", kind: "ask", preview: "Ask b", at: now } }),
    th("c", { done: true }),
    th("x", { workspace: "other", status: "replied" }),
  ];

  it("shows All (not done), the ask, the preview and an unread mark; filters cycle with f", async () => {
    const { client } = fake(threads);
    const app = mount(client);
    await wait();
    let f = app.lastFrame()!;
    shot("inbox-list.txt", f);
    expect(f).toContain("Ask a");
    expect(f).toContain("reply to a");
    expect(f).toContain("●");
    expect(f).toContain("Claude is working");
    expect(f).toContain("Claude · Pebble");
    expect(f).not.toContain("Ask c");
    expect(f).toContain("Ask x"); // another workspace of this Mac
    expect(f).toContain("Pebble");
    expect(f).toContain("other"); // unknown workspace name falls back to the id
    app.stdin.write("f");
    await wait();
    f = app.lastFrame()!;
    expect(f).toContain("Ask a");
    expect(f).not.toContain("Ask b");
    app.stdin.write("f");
    await wait();
    f = app.lastFrame()!;
    expect(f).toContain("Ask c");
    expect(f).not.toContain("Ask a");
  });

  it("counts unread threads per workspace for the picker and Machine lane", () => {
    const { client } = fake(threads);
    expect(unreadCounts(client)("pebble")).toBe(1);
    expect(unreadCounts(client)("other")).toBe(0);
  });

  it("applies thread and message frames live", async () => {
    const { client } = fake([th("a")]);
    const app = mount(client);
    await wait();
    client.emit({ type: "state", entity: "thread", id: "n", value: th("n", { unread: 2 }) } as ServerFrame);
    await wait();
    expect(app.lastFrame()).toContain("Ask n");
    client.emit({ type: "state", entity: "thread", id: "n", value: null } as ServerFrame);
    await wait();
    expect(app.lastFrame()).not.toContain("Ask n");
  });

  it("separates Antigravity and workspace with middle dot (U5)", async () => {
    const { client } = fake([th("a", { agent: "antigravity", workspace: "oasis" })]);
    client.state.workspaces = [{ id: "oasis", name: "oasis", folder: "/tmp/oasis", archived: false, repos: [] }];
    const app = mount(client);
    await wait();
    const f = app.lastFrame()!;
    expect(f).toContain("Antigravity · oasis");
    expect(f).not.toContain("Antigravityoasis");
  });
});

describe("compose", () => {
  it("c opens an agent pick of enabled agents, then a text field; Enter sends inbox.send", async () => {
    const { client, calls } = fake([]);
    client.state.workspaces = [{ ...ws, agents: { antigravity: { enabled: false } } }];
    const app = mount(client, <InboxLane client={client} workspace={client.state.workspaces[0]!} />);
    await wait();
    expect(calls.find((c) => c.cmd === "inbox.threads")?.args).toEqual({ filter: "all" });
    app.stdin.write("@");
    await wait();
    const pick = app.lastFrame()!;
    shot("inbox-compose-pick.txt", pick);
    expect(pick).toContain("@Claude");
    expect(pick).not.toContain("@Antigravity");
    app.stdin.write(ENTER);
    await wait();
    expect(app.lastFrame()).toContain("Workspace for @Claude");
    app.stdin.write(ENTER); // the current workspace is preselected
    await wait();
    app.stdin.write("fix the bug");
    await wait();
    app.stdin.write(ENTER);
    await wait();
    expect(calls.find((c) => c.cmd === "inbox.send")?.args).toEqual({ workspace: "pebble", agent: "claude-code", text: "fix the bug" });
  });

  it("the workspace step lists workspaces where the agent is on and sends to the picked one", async () => {
    const { client, calls } = fake([]);
    const other: Workspace = { id: "zeta", name: "Zeta", folder: "/tmp/zeta", archived: false, repos: [], agents: { "claude-code": { enabled: false } } };
    const third: Workspace = { id: "yarn", name: "Yarn", folder: "/tmp/yarn", archived: false, repos: [] };
    client.state.workspaces = [ws, other, third];
    const app = mount(client);
    await wait();
    app.stdin.write("c");
    await wait();
    app.stdin.write(ENTER); // Claude
    await wait();
    const f = app.lastFrame()!;
    shot("inbox-compose-workspace.txt", f);
    expect(f).toContain("Pebble");
    expect(f).toContain("Yarn");
    expect(f).not.toContain("Zeta");
    app.stdin.write(DOWN);
    await wait();
    app.stdin.write(ENTER);
    await wait();
    app.stdin.write("hello");
    await wait();
    app.stdin.write(ENTER);
    await wait();
    expect(calls.find((c) => c.cmd === "inbox.send")?.args).toEqual({ workspace: "yarn", agent: "claude-code", text: "hello" });
  });
});

describe("thread", () => {
  const t = th("a", { unread: 1, status: "question" });
  const msgs = [
    msg("a", 1, { sender: "owner", kind: "ask", body: "Please add the widget" }),
    msg("a", 2, { body: REPLY, worked_ms: 14 * 60_000, pr_url: "https://github.com/acme/pebble/pull/9", attachments: [{ id: "x", sha256: "abcdef1234567890", name: "shot.png", mime: "image/png", bytes: 2048, width: 16, height: 12 }] }),
    msg("a", 3, { sender: "system", kind: "note", body: "Resumed with a fresh session" }),
  ];

  it("renders messages, Markdown for both senders, dim rules, Mac subline, working activity, and marks the thread read", async () => {
    const { client, calls } = fake(
      [th("a", { unread: 1, status: "working", activity: { text: "Editing src/github/handoff.ts", at: now } })],
      { a: [msg("a", 1, { sender: "owner", kind: "ask", body: "**Please** check a*b*c and __init__" }), ...msgs.slice(1)] },
    );
    client.state.machine = { id: "m1", name: "MacBook Pro" } as never;
    const app = mount(client);
    await wait();
    app.stdin.write(ENTER);
    await wait();
    const f = app.lastFrame()!;
    shot("inbox-thread.txt", f);
    expect(f).toContain("Ask a");
    expect(f).toContain("Pebble · MacBook Pro");
    expect(f).toContain("You to Claude");
    expect(f).toContain("Claude to you");
    expect(f).toContain("Please check a*b*c and __init__");
    expect(f).not.toContain("**Please**");
    expect(f).not.toContain("worked 14 min");
    expect(f).toContain("─".repeat(24));
    expect(f).toContain("Claude is working");
    expect(f).toContain("Editing src/github/handoff.ts");
    expect(f).toContain("Result");
    expect(f).toContain("[x] tests pass");
    expect(f).toContain("[ ] docs");
    expect(f).toMatch(/File\s+Lines/);
    expect(f).toMatch(/a\.ts\s{12}12/); // column padded to "longer-name.ts"
    expect(f).toContain("npm test");
    expect(f).toContain("[image: shot]");
    expect(f).toContain("attachment: shot.png (abcdef12");
    expect(f).toContain("PR: https://github.com/acme/pebble/pull/9");
    expect(f).toContain("· Resumed with a fresh session");
    expect(calls.some((c) => c.cmd === "inbox.read" && c.args.thread === "a")).toBe(true);
  });

  it("header in Inbox lane names the open thread's workspace (U6)", async () => {
    const other: Workspace = { id: "oasis", name: "Oasis", folder: "/tmp/oasis", archived: false, repos: [] };
    const { client } = fake([th("a", { workspace: "oasis", title: "Thread in Oasis" })], { a: msgs });
    client.state.workspaces = [ws, other];
    const svc = {
      ctx: { paths: { home: "/tmp/oasis" }, version: "0.0.0" },
      connect: async () => client,
      exit: () => {},
    } as unknown as Services;
    const app = render(<App services={svc} initial="inbox" />);
    await wait();
    expect(app.lastFrame()).toContain("Inbox · workspace: Pebble");
    app.stdin.write(ENTER);
    await wait();
    expect(app.lastFrame()).toContain("Inbox · workspace: Oasis");
    app.stdin.write(ESC);
    await wait();
    expect(app.lastFrame()).toContain("Inbox · workspace: Pebble");
  });

  it("shows one line for a handover on either side", async () => {
    const from = fake([th("a", { handoff_from: { machine: "studio", thread: "s1" } })], { a: msgs });
    const appFrom = mount(from.client);
    await wait();
    appFrom.stdin.write(ENTER);
    await wait();
    expect(appFrom.lastFrame()).toContain("Handed over from studio");
    expect(appFrom.lastFrame()).not.toContain("Handed over to");
    const to = fake([th("a", { done: true, handoff_to: { machine: "mini", thread: "m1" } })], { a: msgs });
    const appTo = mount(to.client);
    await wait();
    appTo.stdin.write("f");
    await wait();
    appTo.stdin.write("f");
    await wait();
    appTo.stdin.write(ENTER);
    await wait();
    expect(appTo.lastFrame()).toContain("Handed over to mini");
  });

  it("done, reopen, reply, fresh reply and forward send the right commands", async () => {
    const { client, calls } = fake([t], { a: msgs });
    const app = mount(client);
    await wait();
    app.stdin.write(ENTER);
    await wait();
    app.stdin.write("d");
    await wait();
    app.stdin.write("o"); // thread in the fake is not updated, so `o` is ignored until done: send via a frame
    client.emit({ type: "state", entity: "thread", id: "a", value: { ...t, done: true } } as ServerFrame);
    await wait();
    expect(app.lastFrame()).toContain("Done · o reopen");
    app.stdin.write("o");
    await wait();
    app.stdin.write("R");
    await wait();
    app.stdin.write("start over");
    await wait();
    app.stdin.write(ENTER);
    await wait();
    app.stdin.write("F");
    await wait();
    expect(app.lastFrame()).toContain("@Antigravity");
    expect(app.lastFrame()).not.toContain("@Claude");
    app.stdin.write(ENTER);
    await wait();
    const cmds = calls.map((c) => c.cmd);
    expect(cmds).toContain("inbox.done");
    expect(cmds).toContain("inbox.reopen");
    expect(calls.find((c) => c.cmd === "inbox.reply")?.args).toEqual({ thread: "a", text: "start over", fresh: true });
    expect(calls.find((c) => c.cmd === "inbox.forward")?.args).toEqual({ thread: "a", agent: "antigravity" });
  });

  it("i shows session details with runs, denials and the resume command", async () => {
    const { client } = fake([t], { a: msgs });
    const app = mount(client);
    await wait();
    app.stdin.write(ENTER);
    await wait();
    app.stdin.write("i");
    await wait();
    const f = app.lastFrame()!;
    shot("inbox-session.txt", f);
    expect(f).toContain("sess-1");
    expect(f).toContain("replied");
    expect(f).toContain("Worked 14 min");
    expect(f).toContain("Bash(rm)");
    expect(f).toContain("claude --resume sess-1");
    app.stdin.write(ESC);
    await wait();
    expect(app.lastFrame()).toContain("Please add the widget");
  });

  it("reply @ hand-over lists other enabled agents, sends with agent, and sender lines use message.agent", async () => {
    const handedMsgs: Message[] = [
      msg("a", 1, { sender: "owner", kind: "ask", body: "Start" }),
      msg("a", 2, { sender: "agent", agent: "claude-code", kind: "reply", body: "From Claude" }),
      msg("a", 3, { sender: "system", kind: "note", body: "Handed over to Antigravity" }),
      msg("a", 4, { sender: "agent", agent: "antigravity", kind: "reply", body: "From Antigravity" }),
    ];
    const { client, calls } = fake([th("a", { agent: "antigravity" })], { a: handedMsgs });
    const app = mount(client);
    await wait();
    app.stdin.write(ENTER);
    await wait();
    expect(app.lastFrame()).toContain("Claude to you");
    expect(app.lastFrame()).toContain("Antigravity to you");

    app.stdin.write("r");
    await wait();
    expect(app.lastFrame()).toContain("Reply to Antigravity, or @ to hand over");
    app.stdin.write("@");
    await wait();
    const pickFrame = app.lastFrame()!;
    shot("inbox-handover-pick.txt", pickFrame);
    expect(pickFrame).toContain("Hand over to another agent");
    expect(pickFrame).toContain("@Claude");
    expect(pickFrame).not.toContain("@Antigravity");
    app.stdin.write(ENTER);
    await wait();
    expect(app.lastFrame()).toContain("Hand over to Claude");
    app.stdin.write("take over");
    await wait();
    app.stdin.write(ENTER);
    await wait();
    expect(calls.find((c) => c.cmd === "inbox.reply")?.args).toEqual({ thread: "a", text: "take over", agent: "claude-code" });
  });
});

describe("markdown", () => {
  it("renders a numbered list and a quote", () => {
    const app = render(<Markdown body={"1. one\n2. two\n\n> note"} />);
    expect(app.lastFrame()).toContain("1. one");
    expect(app.lastFrame()).toContain("│ note");
  });
});

describe("Agents tab", () => {
  it("toggles an agent and a pre-approved switch with workspace.update", async () => {
    const { client, calls } = fake([]);
    const app = mount(client, <WorkspaceLane client={client} workspace={ws} />);
    await wait();
    app.stdin.write("\x1B[C".repeat(4)); // Repos > Git > Files > Terminal > Agents
    await wait();
    shot("inbox-agents-tab.txt", app.lastFrame());
    expect(app.lastFrame()).toContain("[x] @Claude");
    app.stdin.write(ENTER);
    await wait();
    app.stdin.write(DOWN.repeat(3));
    await wait();
    app.stdin.write(" ");
    await wait();
    const ups = calls.filter((c) => c.cmd === "workspace.update").map((c) => c.args);
    expect(ups[0]).toEqual({ workspace: "pebble", agents: { "claude-code": { enabled: false } } });
    expect(ups[1]).toEqual({ workspace: "pebble", preapproved: { checks: true, push_pr: false } });
  });
});

describe("bodyUnderSubject", () => {
  it("drops only a first line equal to the subject", async () => {
    const { bodyUnderSubject } = await import("./Thread.tsx");
    expect(bodyUnderSubject("Fix it.\n\n## Check", "Fix it.")).toBe("## Check");
    expect(bodyUnderSubject("Other\nFix it.", "Fix it.")).toBe("Other\nFix it.");
    expect(bodyUnderSubject("Fix it.", undefined)).toBe("Fix it.");
  });
});
