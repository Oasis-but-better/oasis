// TUI tests: ink-testing-library over a temp home and a fake runner. No real launchctl, brew, sudo or ~.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { CliContext } from "../cli/context.ts";
import { wantsTui } from "../cli/main.ts";
import { fakeRunner, healthyMac, makeCtx, tmpRoot, type FakeRunner } from "../cli/testkit.ts";
import { listWorkspaces } from "../cli/wsStore.ts";
import { issueToken, listDevices } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { App, type ScreenId } from "./App.tsx";
import { createJobs } from "./jobs.ts";
import { jobContext, makeServices, type Services } from "./services.ts";

const root = tmpRoot();
const ENTER = "\r";
const DOWN = "\x1B[B";
const TAB = "\t";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 5000): Promise<void> {
  for (let t = 0; t < ms; t += 25) {
    if (check()) return;
    await sleep(25);
  }
  expect(check()).toBe(true);
}

function seed(ctx: CliContext, id: string, folder: string): void {
  mkdirSync(folder, { recursive: true });
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    store.upsert("workspaces", id, { id, name: id, folder, repos: [], archived: false, managed: false, hosts: {} }, id);
  } finally {
    store.close();
  }
}

interface Harness {
  ctx: CliContext;
  runner: FakeRunner;
  svc: Services;
  suspended: string[][];
  exited: () => boolean;
  ui: ReturnType<typeof render>;
  frame: () => string;
  press: (keys: string) => Promise<void>;
}

function start(screen: ScreenId = "overview", prepare: (ctx: CliContext) => void = () => undefined): Harness {
  const runner = fakeRunner(healthyMac);
  const ctx = makeCtx(root.dir(), runner);
  prepare(ctx);
  const suspended: string[][] = [];
  let exited = false;
  const svc = makeServices(ctx, {
    jobs: createJobs(),
    suspend: async (cmd, args) => (suspended.push([cmd, ...args]), { ok: true, message: `${cmd} finished` }),
    exit: () => void (exited = true),
  });
  const ui = render(<App services={svc} initial={screen} />);
  const frame = () => ui.lastFrame() ?? "";
  // Each key on its own, as a person types.
  const press = async (keys: string) => {
    ui.stdin.write(keys);
    await sleep(60);
  };
  return { ctx, runner, svc, suspended, exited: () => exited, ui, frame, press };
}

describe("oasis with no arguments", () => {
  it("opens the TUI only on a terminal and only without arguments", () => {
    expect(wantsTui([], true)).toBe(true);
    expect(wantsTui([], false)).toBe(false);
    expect(wantsTui(["status"], true)).toBe(false);
    expect(wantsTui(["--help"], true)).toBe(false);
  });
});

describe("navigation", () => {
  it("number keys and Tab switch screens; the legend shows; q quits", async () => {
    const h = start("overview", (ctx) => seed(ctx, "pebble", join(root.dir(), "user", "Workspaces", "pebble")));
    await until(() => h.frame().includes("Doctor"));
    expect(h.frame()).toContain("1-9 screen");
    expect(h.frame()).toContain("s start");
    await h.press("3");
    await until(() => h.frame().includes("pebble"));
    expect(h.frame()).toContain("From the store (daemon stopped)");
    await h.press(TAB);
    await until(() => h.frame().includes("Claude hosts (one per workspace)"));
    await h.press("9");
    await until(() => h.frame().includes("following"));
    await h.press("q");
    expect(h.exited()).toBe(true);
    h.ui.unmount();
  });

  it("the overview lists doctor checks with their fixes", async () => {
    const h = start();
    await until(() => h.frame().includes("problem") || h.frame().includes("All good"));
    expect(h.frame()).toMatch(/warn\s+Daemon\s+not running/);
    expect(h.frame()).toContain("Run: oasis start");
    h.ui.unmount();
  });
});

describe("workspaces", () => {
  it("c turns the Claude host on through the same command as oasis hosts", async () => {
    const h = start("workspaces", (ctx) => seed(ctx, "pebble", join(root.dir(), "user", "Workspaces", "pebble")));
    await until(() => h.frame().includes("pebble"));
    await h.press("c");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(listWorkspaces(h.ctx).find((w) => w.id === "pebble")?.hosts?.claude).toBe(true);
    expect(h.runner.lines().some((l) => l.startsWith("launchctl bootstrap"))).toBe(true);
    await until(() => h.frame().includes("pebble: claude host on"));
    h.ui.unmount();
  });

  it("x asks first, then moves the folder to the Trash", async () => {
    const folder = join(root.dir(), "user", "Workspaces", "pebble");
    const h = start("workspaces", (ctx) => seed(ctx, "pebble", folder));
    await until(() => h.frame().includes("pebble"));
    await h.press("x");
    await until(() => h.frame().includes("to the Trash and forget pebble? [y/N]"));
    expect(existsSync(folder)).toBe(true);
    await h.press("y");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(h.ctx.paths.trash)).toContain("pebble");
    expect(listWorkspaces(h.ctx)).toEqual([]);
    h.ui.unmount();
  });

  it("n adds a folder, asking about each host", async () => {
    const folder = join(root.dir(), "user", "proj");
    mkdirSync(folder, { recursive: true });
    const h = start("workspaces");
    await until(() => h.frame().includes("No workspaces"));
    await h.press("n");
    await h.press(DOWN);
    await h.press(DOWN);
    await h.press(ENTER);
    await h.press(ENTER);
    await h.press(folder);
    await h.press(ENTER);
    await until(() => h.frame().includes("Claude Code remote-control host"));
    await h.press("n");
    await until(() => h.frame().includes("Antigravity remote control"));
    await h.press("n");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(listWorkspaces(h.ctx).map((w) => w.folder)).toEqual([folder]);
    h.ui.unmount();
  });
});

describe("setup, skills, power, pairing", () => {
  it("Enter runs one setup step and marks it done", async () => {
    const h = start("setup");
    await h.press(DOWN);
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().status === "ok");
    expect(existsSync(h.ctx.paths.configFile)).toBe(true);
    await until(() => h.frame().includes("1 of 6 steps done"));
    h.ui.unmount();
  });

  it("a sign-in a step starts goes to the plain terminal", async () => {
    const h = start();
    const ctx = jobContext(h.svc, h.ctx.io);
    const r = await ctx.runner.run("gh", ["auth", "login"], { inherit: true });
    expect(r.code).toBe(0);
    expect(h.suspended).toEqual([["gh", "auth", "login"]]);
    expect(h.runner.lines()).not.toContain("gh auth login");
    h.ui.unmount();
  });

  it("skills c runs the linker in check mode", async () => {
    const h = start("skills");
    await h.press("c");
    await until(() => h.svc.jobs.get().status !== "running" && h.svc.jobs.get().status !== "idle");
    const call = h.runner.calls.find((c) => c.cmd === "bash");
    expect(call?.args.slice(-1)).toEqual(["--check"]);
    h.ui.unmount();
  });

  it("power: p sets a profile; i runs sudo in the plain terminal", async () => {
    const h = start("power");
    await until(() => h.frame().includes("Profile"));
    await h.press("p");
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().status === "ok");
    expect(JSON.parse(readFileSync(h.ctx.paths.powerFile, "utf8"))).toMatchObject({ power: { lidOpen: "awake", lidClosed: "awake" } });
    await until(() => h.frame().includes("server"));
    await h.press("i");
    await until(() => h.suspended.length === 1);
    const argv = h.suspended[0]!;
    expect(argv[0]).toBe("sudo");
    expect(argv.slice(-2)).toEqual(["power", "install"]);
    expect(argv).toContain(`OASIS_HOME=${h.ctx.env.OASIS_HOME}`);
    expect(h.runner.lines().some((l) => l.startsWith("sudo"))).toBe(false);
    h.ui.unmount();
  });

  it("pairing: x revokes a device after a yes", async () => {
    const h = start("pairing", (ctx) => {
      const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        issueToken(store, "iPhone");
      } finally {
        store.close();
      }
    });
    await until(() => h.frame().includes("iPhone"));
    await h.press("x");
    await until(() => h.frame().includes("[y/N]"));
    await h.press("y");
    await until(() => h.svc.jobs.get().status === "ok");
    const store = new Store({ dataDir: h.ctx.paths.data, clock: h.ctx.clock });
    try {
      expect(listDevices(store).every((t) => t.revoked_at !== null)).toBe(true);
    } finally {
      store.close();
    }
    h.ui.unmount();
  });
});
