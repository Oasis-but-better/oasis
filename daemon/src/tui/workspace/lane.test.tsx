import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { GraphCommit, Workspace } from "../../contract/index.ts";
import { emptyState, type DaemonClient } from "../client.ts";
import { TypingContext } from "../ui.tsx";
import { asciiGraph, relTime } from "./graph.ts";
import { WorkspaceLane } from "./Lane.tsx";

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const DOWN = "\x1B[B";
const RIGHT = "\x1B[C";
const LEFT = "\x1B[D";
const ENTER = "\r";
const TAB = "\t";
const ESC = "\x1B";

const ws: Workspace = {
  id: "pebble", name: "Pebble", folder: "/tmp/pebble", archived: false,
  repos: [{ id: "acme/pebble", path: "/tmp/pebble" } as Workspace["repos"][number]],
};

const commits: GraphCommit[] = [
  { sha: "aaaaaaa1", parents: ["bbbbbbb2", "ccccccc3"], subject: "Merge feature", author: "Ada", date: "2026-12-01T10:00:00Z", refs: ["HEAD -> main", "origin/main"] },
  { sha: "ccccccc3", parents: ["bbbbbbb2"], subject: "Add widget", author: "Bo", date: "2026-11-30T10:00:00Z", refs: ["feature"] },
  { sha: "bbbbbbb2", parents: [], subject: "Initial commit", author: "Ada", date: "2026-11-01T10:00:00Z", refs: [] },
];

/** A fake daemon: answers read commands by filling state, like the real state frames. */
function fake(): { client: DaemonClient; calls: { cmd: string; args: Record<string, unknown> }[] } {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const state = { ...emptyState(), workspaces: [ws] };
  const listeners = new Set<() => void>();
  const client = {
    state,
    closed: false,
    async command(cmd: string, args: Record<string, unknown>) {
      calls.push({ cmd, args });
      if (cmd === "repo.graph") state.repoGraphs[`pebble|acme/pebble|0`] = { workspace: "pebble", repo: "acme/pebble", commits, read_at: "" };
      if (cmd === "fs.list") {
        state.fsDirs[`pebble|${args.path}`] = {
          workspace: "pebble", path: String(args.path), read_at: "",
          entries: args.path === ""
            ? [{ name: "src", kind: "dir", modified: "" }, { name: "README.md", kind: "file", size: 12, modified: "", git: "modified" }]
            : [{ name: "main.ts", kind: "file", size: 5, modified: "" }],
        };
      }
      if (cmd === "fs.read") {
        state.fsFiles[`pebble|${args.path}|0`] = {
          workspace: "pebble", path: String(args.path), size: 12, modified: "", offset: 0,
          data: Buffer.from("# Pebble\nhello\n").toString("base64"),
        };
      }
      if (cmd === "repo.overview") {
        state.repoOverviews[`pebble|acme/pebble`] = {
          workspace: "pebble", repo: "acme/pebble", default_branch: "main", github: true, read_at: "",
          status: { branch: "main", ahead: 2, behind: 1, clean: false, staged: 1, unstaged: 2, untracked: 0, conflicted: 0 },
          prs: [{ number: 7, title: "Fix the thing", author: "ada", state: "open", draft: false, branch: "fix", updated_at: "", url: "" }],
          counts: { open: 1, merged: 0, closed: 0 }, branches: [], commits: [], commits_from: "main", default_behind: 0,
        };
      }
      await Promise.resolve(); // a real reply arrives after the screen has subscribed
      for (const l of listeners) l();
      return { ok: true };
    },
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  } as unknown as DaemonClient;
  return { client, calls };
}

const mount = (client: DaemonClient) =>
  render(<TypingContext.Provider value={{ current: 0 }}><WorkspaceLane client={client} workspace={ws} /></TypingContext.Provider>);

const evidence = (name: string, frame: string | undefined) => {
  const dir = process.env.OASIS_EVIDENCE_DIR; // opt-in: save frames as evidence
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `workspace-${name}.txt`), `${frame ?? ""}\n`);
};

describe("asciiGraph", () => {
  it("opens a lane for a merge's second parent and closes it at the fork point", () => {
    expect(asciiGraph(commits)).toEqual(["*", "| *", "* |"]);
  });
  it("relTime is short", () => {
    expect(relTime("2026-12-01T10:00:00Z", Date.parse("2026-12-03T10:00:00Z"))).toBe("2d");
  });
});

describe("WorkspaceLane", () => {
  it("shows the repo summary, then switches sub-tabs with Tab and arrows", async () => {
    const { client } = fake();
    const { stdin, lastFrame } = mount(client);
    await wait();
    expect(lastFrame()).toContain("acme/pebble");
    expect(lastFrame()).not.toContain("reading");
    expect(lastFrame()).toContain("main · 3 changed · ↑2 ↓1 · 1 open PRs");
    expect(lastFrame()).toContain("#7 Fix the thing");
    evidence("repos", lastFrame());
    stdin.write(TAB);
    await wait();
    expect(lastFrame()).toContain("commits");
    stdin.write(RIGHT);
    stdin.write(RIGHT);
    await wait();
    expect(lastFrame()).toContain("cd \"/tmp/pebble\"");
    stdin.write(RIGHT);
    await wait();
    expect(lastFrame()).toContain("Agents you can tag in this inbox");
    stdin.write(LEFT);
    stdin.write(LEFT);
    stdin.write(LEFT);
    stdin.write(LEFT);
    await wait();
    expect(lastFrame()).toContain("main · 3 changed");
  });

  it("renders the git log with graph, hash, subject, author, time and branch labels", async () => {
    // A fixed clock, two days after the newest commit. Only Date is faked; timers stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    try {
      const { client, calls } = fake();
      const { stdin, lastFrame } = mount(client);
      await wait();
      stdin.write(TAB);
      await wait(100);
      const f = lastFrame()!;
      expect(calls.some((c) => c.cmd === "repo.graph")).toBe(true);
      expect(f).toContain("aaaaaaa  2d Ada Merge feature");
      expect(f).toContain("*   aaaaaaa");
      expect(f).not.toContain("all by");
      expect(f).toContain("| * ccccccc");
      expect(f).toContain("(HEAD -> main, origin/main)");
      expect(f).toContain("| * ccccccc  3d Bo Add widget");
      expect(f).toContain("(feature)");
      evidence("git", f);
    } finally {
      vi.useRealTimers();
    }
  });

  it("browses folders, opens a file in the pager, and goes back", async () => {
    const { client, calls } = fake();
    const { stdin, lastFrame } = mount(client);
    await wait();
    stdin.write(TAB);
    stdin.write(TAB);
    await wait(100);
    expect(lastFrame()).toContain("src/");
    expect(lastFrame()).toContain("README.md");
    evidence("files", lastFrame());
    stdin.write(DOWN);
    await wait();
    stdin.write(ENTER);
    await wait(100);
    const pager = lastFrame()!;
    expect(calls).toContainEqual({ cmd: "fs.read", args: { workspace: "pebble", path: "README.md" } });
    expect(pager).toContain("# Pebble");
    expect(pager).toContain("hello");
    expect(pager).toContain("Esc/← close");
    evidence("pager", pager);
    stdin.write(ESC);
    await wait(100);
    expect(lastFrame()).toContain("README.md");
    stdin.write("\x1B[A");
    await wait();
    stdin.write(ENTER);
    await wait(100);
    expect(lastFrame()).toContain("main.ts");
    stdin.write("h");
    await wait(100);
    expect(lastFrame()).toContain("README.md");
  });
});
