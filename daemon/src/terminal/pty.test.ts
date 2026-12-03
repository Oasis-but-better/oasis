// One real shell on a real PTY, through the manager. No user shell files: /bin/sh, in a temp folder.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { TerminalServerFrame } from "../contract/index.ts";
import { Store } from "../store/index.ts";
import { TerminalManager, type TerminalClient } from "./manager.ts";
import { nodePtySpawner, type Pty } from "./pty.ts";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => cleanup?.());

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it("runs a real shell: folder, input, resize, a flood under backpressure, close", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oasis-pty-")));
  const store = new Store({ dataDir: join(dir, "data") });
  store.upsert("workspaces", "w", { id: "w", name: "W", folder: dir, repos: [], archived: false });
  store.setTerminalEnabled(true);
  store.requestTerminal("n", "iphone");
  store.decideTerminalNode("n", "approved");
  const pids: number[] = [];
  let paused = 0;
  const real = nodePtySpawner({ file: "/bin/sh", args: [] });
  const manager = new TerminalManager({
    store,
    spawn: async (spec) => {
      const p = await real(spec);
      pids.push(p.pid);
      return { ...p, pause: () => (paused++, p.pause()) } satisfies Pty;
    },
  });
  cleanup = async () => {
    await manager.shutdown();
    for (const p of pids) if (alive(p)) process.kill(p, "SIGKILL");
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  const frames: TerminalServerFrame[] = [];
  let queued = 0;
  let out = "";
  let bytes = 0;
  const c: TerminalClient = {
    peer: { id: "n", name: "iphone" },
    send: (f) => {
      frames.push(f);
      if (f.type !== "terminal.output") return;
      const b = Buffer.from(f.data, "base64");
      bytes += b.length;
      if (flood) queued += b.length;
      else out += b.toString();
    },
    buffered: () => queued,
    isOpen: () => true,
  };
  let flood = false;
  const until = async (pred: () => boolean, what: string) => {
    for (let i = 0; i < 500; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout: ${what}; got ${JSON.stringify(out.slice(-300))}`);
  };
  manager.handle(c, { type: "terminal.open", id: "1", workspace: "w", cols: 80, rows: 24 });
  await until(() => frames.some((f) => f.type === "terminal.opened" || f.type === "terminal.denied"), "opened");
  const opened = frames.find((f) => f.type === "terminal.opened");
  if (opened?.type !== "terminal.opened") throw new Error(JSON.stringify(frames[0]));
  const { terminal } = opened;
  const type = (s: string) => manager.handle(c, { type: "terminal.input", terminal, data: Buffer.from(s).toString("base64") });

  type("pwd; test -t 0 && echo is-a-tty; stty size\r");
  await until(() => out.includes("\nis-a-tty") && out.includes("24 80"), "first output");
  expect(out).toContain(dir);
  manager.handle(c, { type: "terminal.resize", terminal, cols: 132, rows: 40 });
  type("stty size\r");
  await until(() => out.includes("40 132"), "resize");

  flood = true;
  bytes = 0;
  type("yes\r");
  await until(() => paused > 0, "pause");
  await new Promise((r) => setTimeout(r, 500));
  // The fake socket never drains: the shell is held at about one high-water mark.
  expect(bytes).toBeLessThan(1024 * 1024);
  flood = false;
  queued = 0;
  type("\x03");
  type("echo done-$((40+2))\r");
  await until(() => out.includes("done-42"), "ctrl-C");

  manager.handle(c, { type: "terminal.close", terminal });
  expect(frames.at(-1)).toMatchObject({ type: "terminal.exit", reason: "closed" });
  await until(() => !alive(pids[0]!), "shell exit");
});
