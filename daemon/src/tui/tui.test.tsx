// TUI tests: ink-testing-library over a temp home and a fake runner. No real launchctl, brew, sudo or ~.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { CliContext } from "../cli/context.ts";
import { runCli, wantsTui } from "../cli/main.ts";
import { absent, bad, fakeRunner, healthyMac, ok, makeCtx, tmpRoot, type FakeRunner } from "../cli/testkit.ts";
import { listWorkspaces, readHostSettings } from "../cli/wsStore.ts";
import { localCliCommand } from "./screens/Workspaces.tsx";
import { issueToken, listDevices } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { App, type Focus, type ScreenId, type Size } from "./App.tsx";
import { createJobs } from "./jobs.ts";
import { jobContext, makeServices, runJob, type Services } from "./services.ts";
import { realRunner, stopChildren } from "../cli/runner.ts";

const root = tmpRoot();
const ENTER = "\r";
const DOWN = "\x1B[B";
const TAB = "\t";
const UP = "\x1B[A";
const RIGHT = "\x1B[C";
const LEFT = "\x1B[D";
const ESC = "\x1B";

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

function start(
  screen: ScreenId = "overview",
  prepare: (ctx: CliContext) => void = () => undefined,
  size?: Size,
  focus: Focus = "screen",
  onRun?: (cmd: string, args: readonly string[]) => ReturnType<typeof ok> | undefined,
): Harness {
  const runner = fakeRunner((cmd, args) => onRun?.(cmd, args) ?? healthyMac(cmd, args, {}));
  const ctx = makeCtx(root.dir(), runner);
  prepare(ctx);
  const suspended: string[][] = [];
  let exited = false;
  const svc = makeServices(ctx, {
    jobs: createJobs(),
    suspend: async (cmd, args) => (suspended.push([cmd, ...args]), { ok: true, message: `${cmd} finished` }),
    exit: () => void (exited = true),
  });
  const ui = render(<App services={svc} initial={screen} {...(size ? { size } : {})} focus={focus} />);
  const frame = () => ui.lastFrame() ?? "";
  // Each key on its own, as a person types.
  // It returns once the screen shows the key (or 250 ms pass for a key that changes nothing), then lets the effects settle.
  const press = async (keys: string) => {
    const before = ui.lastFrame();
    ui.stdin.write(keys);
    for (let t = 0; t < 250 && ui.lastFrame() === before; t += 10) await sleep(10);
    await sleep(40);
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
    expect(h.frame()).toContain("1-9,0 screen");
    await until(() => h.frame().includes("s start"));
    await h.press("3");
    await until(() => h.frame().includes("pebble"));
    expect(h.frame()).toContain("From the store (daemon stopped)");
    await h.press(TAB);
    await until(() => h.frame().includes("Serve Claude Code"));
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

describe("arrows and Enter", () => {
  const menuLine = (frame: string, name: string) => frame.split("\n").find((l) => l.includes(name)) ?? "";

  it("the menu has focus at launch: Up/Down show a screen, Enter goes in, Esc comes back", async () => {
    const h = start("overview", () => undefined, undefined, "menu");
    await until(() => h.frame().includes("Doctor"));
    expect(h.frame()).toContain("Enter open");
    expect(menuLine(h.frame(), "1 Overview")).toContain("> ");
    await h.press(DOWN);
    await until(() => h.frame().includes("steps done in this session"));
    expect(menuLine(h.frame(), "2 Setup")).toContain("> ");
    await h.press(UP);
    await until(() => h.frame().includes("Doctor"));
    await h.press(RIGHT);
    await until(() => h.frame().includes("Esc back"));
    expect(h.frame()).toContain("s start");
    await h.press(ESC);
    await until(() => h.frame().includes("Enter open"));
    await h.press(DOWN);
    await h.press(ENTER);
    await until(() => h.frame().includes("Esc back"));
    await h.press(LEFT);
    await until(() => h.frame().includes("Enter open"));
    h.ui.unmount();
  });

  it("screen keys are inactive while the menu has focus; numbers still switch", async () => {
    const h = start("skills", () => undefined, undefined, "menu");
    await h.press("c");
    await sleep(100);
    expect(h.svc.jobs.get().status).toBe("idle");
    expect(h.runner.calls.some((c) => c.cmd === "bash")).toBe(false);
    await h.press("2");
    await until(() => h.frame().includes("steps done in this session"));
    h.ui.unmount();
  });

  it("an action list runs with Enter: the same command as the letter key", async () => {
    const h = start("overview");
    await until(() => h.frame().includes("Start daemon"));
    await h.press(DOWN);
    await h.press(DOWN);
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().title === "Restart the daemon");
    expect(h.runner.calls.length).toBeGreaterThan(0);
    h.ui.unmount();
  });

  it("Workspaces: Enter on a row opens its actions, Enter on one opens session picker", async () => {
    const h = start("workspaces", (ctx) => seed(ctx, "pebble", join(root.dir(), "user", "Workspaces", "pebble")));
    await until(() => h.frame().includes("pebble"));
    await h.press(ENTER);
    await until(() => h.frame().includes("Open remote session"));
    expect(h.frame()).toContain("Run CLI locally");
    expect(h.frame()).toContain("Esc cancel");
    await h.press(ENTER);
    await until(() => h.frame().includes("Open session in pebble"));
    expect(h.frame()).toContain("Claude Code");
    expect(h.frame()).toContain("Antigravity");
    h.ui.unmount();
  });

  it("Workspaces: v opens Environment; keys show set or missing; the typed value is masked and never shown", async () => {
    const SECRET = "tui-secret-VALUE-55";
    const repo = join(root.dir(), "user", "Workspaces", "pebble", "api");
    const h = start("workspaces", (ctx) => {
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, ".gitignore"), "/.env\n");
      writeFileSync(join(repo, ".env.example"), "API_KEY=\nREGION=eu\n");
      writeFileSync(join(repo, ".env"), "REGION=us\n");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        store.upsert("workspaces", "pebble", { id: "pebble", name: "pebble", folder: dirname(repo), repos: [{ id: "me/api", workspace: "pebble", path: repo, check: null, default_branch: "main" }], archived: false, managed: false, hosts: {} }, "pebble");
      } finally {
        store.close();
      }
    });
    await until(() => h.frame().includes("pebble"));
    await h.press("v");
    await until(() => h.frame().includes("Environment: me/api"));
    await until(() => /REGION\s+set/.test(h.frame())); // keys load after the title
    expect(h.frame()).toMatch(/API_KEY\s+missing|API_KEY\s+template only/);
    expect(h.frame()).toMatch(/REGION\s+set/);
    await h.press(ENTER);
    await until(() => h.frame().includes("API_KEY in .env:"));
    for (const ch of SECRET) await h.press(ch);
    expect(h.frame()).toContain("•".repeat(SECRET.length));
    expect(h.frame()).not.toContain(SECRET);
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().status === "ok");
    expect(h.frame()).not.toContain(SECRET);
    expect(h.svc.jobs.get().lines).toEqual(["set API_KEY in me/api .env"]);
    expect(readFileSync(join(repo, ".env"), "utf8")).toContain(`API_KEY=${SECRET}`);
    await until(() => /API_KEY\s+set/.test(h.frame()));
    h.ui.unmount();
  });

  it("Environment: a adds a key, d deletes one, t syncs the template; the value never shows", async () => {
    const SECRET = "tui-secret-VALUE-77";
    const repo = join(root.dir(), "user", "Workspaces", "pebble", "api");
    const h = start("workspaces", (ctx) => {
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, ".gitignore"), "/.env\n");
      writeFileSync(join(repo, ".env.example"), "API_KEY=\nREGION=eu\n");
      writeFileSync(join(repo, ".env"), `REGION=us\nONLY_ENV=${SECRET}\n`);
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        store.upsert("workspaces", "pebble", { id: "pebble", name: "pebble", folder: dirname(repo), repos: [{ id: "me/api", workspace: "pebble", path: repo, check: null, default_branch: "main" }], archived: false, managed: false, hosts: {} }, "pebble");
      } finally {
        store.close();
      }
    });
    await until(() => h.frame().includes("pebble"));
    await h.press("v");
    await until(() => /ONLY_ENV\s+set/.test(h.frame()));
    // t: the only-in-.env key goes to the template as a name.
    await h.press("t");
    await until(() => h.svc.jobs.get().prompt !== undefined);
    await h.press("y");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("API_KEY=\nREGION=eu\nONLY_ENV=\n");
    // a: name, then the masked value, then the template question (declined).
    await h.press("a");
    await until(() => h.frame().includes("New key in"));
    for (const ch of "NEWKEY") await h.press(ch);
    await h.press(ENTER);
    await until(() => h.frame().includes("NEWKEY in"));
    for (const ch of SECRET) await h.press(ch);
    expect(h.frame()).toContain("•".repeat(SECRET.length));
    expect(h.frame()).not.toContain(SECRET);
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().prompt !== undefined);
    await h.press("n");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(readFileSync(join(repo, ".env"), "utf8")).toContain(`NEWKEY=${SECRET}`);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).not.toContain("NEWKEY");
    expect(h.frame()).not.toContain(SECRET);
    // d: the selected key (first row, API_KEY is not in .env; move to REGION) is deleted after a confirm, then the template question.
    await until(() => /NEWKEY\s+set/.test(h.frame()));
    await h.press(DOWN);
    await h.press("d");
    await until(() => h.svc.jobs.get().prompt !== undefined);
    await h.press("y");
    await until(() => h.svc.jobs.get().prompt !== undefined);
    await h.press("y");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(readFileSync(join(repo, ".env"), "utf8")).not.toContain("REGION");
    expect(readFileSync(join(repo, ".env.example"), "utf8")).not.toContain("REGION");
    expect(JSON.stringify(h.svc.jobs.get().lines)).not.toContain(SECRET);
    expect(h.frame()).not.toContain(SECRET);
    h.ui.unmount();
  });

  it("Environment: an invalid key name or an empty value shows a reason, and writes no .env", async () => {
    const repo = join(root.dir(), "user", "Workspaces", "pebble", "api");
    const h = start("workspaces", (ctx) => {
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, ".gitignore"), "/.env\n");
      writeFileSync(join(repo, ".env.example"), "API_KEY=\n");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        store.upsert("workspaces", "pebble", { id: "pebble", name: "pebble", folder: dirname(repo), repos: [{ id: "me/api", workspace: "pebble", path: repo, check: null, default_branch: "main" }], archived: false, managed: false, hosts: {} }, "pebble");
      } finally {
        store.close();
      }
    });
    await until(() => h.frame().includes("pebble"));
    await h.press("v");
    await until(() => /API_KEY\s+template only/.test(h.frame()));
    await h.press("a");
    await until(() => h.frame().includes("New key in"));
    for (const ch of "1BAD") await h.press(ch);
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().lines.some((l) => l.includes("A key name starts with")));
    await until(() => h.svc.jobs.get().status !== "running");
    await h.press("a");
    await until(() => h.frame().includes("New key in"));
    for (const ch of "OK.KEY") await h.press(ch);
    await h.press(ENTER);
    await until(() => h.frame().includes("OK.KEY in"));
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().lines.some((l) => l.includes("OK.KEY needs a value")));
    expect(existsSync(join(repo, ".env"))).toBe(false);
    // d on a template-only key removes it from the template only and creates no .env.
    await until(() => h.svc.jobs.get().status !== "running");
    await h.press("d");
    await until(() => h.svc.jobs.get().prompt !== undefined);
    await h.press("y");
    await until(() => h.svc.jobs.get().prompt !== undefined);
    await h.press("y");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(existsSync(join(repo, ".env"))).toBe(false);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("");
    h.ui.unmount();
  });

  it("Workspaces: the rows after the list are New workspace and Refresh", async () => {
    const h = start("workspaces", (ctx) => seed(ctx, "pebble", join(root.dir(), "user", "Workspaces", "pebble")));
    await until(() => h.frame().includes("pebble"));
    await h.press(DOWN);
    await h.press(ENTER);
    await until(() => h.frame().includes("Clone GitHub repos into a new folder"));
    h.ui.unmount();
  });
});

describe("focus, scrolling and remounts", () => {
  const SMALL = { rows: 24, cols: 80 };

  it("Down alone reaches content below the fold at 80x24, and Up scrolls back", async () => {
    const h = start("overview", () => undefined, SMALL, "menu");
    await until(() => h.frame().includes("PgUp/PgDn"));
    await h.press(ENTER);
    expect(h.frame()).not.toContain("Disk");
    for (let i = 0; i < 40 && !h.frame().includes("Disk"); i++) await h.press(DOWN);
    expect(h.frame()).toContain("Disk");
    expect(h.frame().split("\n").length).toBeLessThanOrEqual(24);
    for (let i = 0; i < 40 && !h.frame().includes("> Start daemon"); i++) await h.press(UP);
    expect(h.frame()).toContain("> Start daemon");
    expect(h.frame()).not.toContain("Disk");
    h.ui.unmount();
  });

  it("a number key or Tab puts focus on the screen", async () => {
    const h = start("overview", () => undefined, undefined, "menu");
    await h.press("3");
    await until(() => h.frame().includes("Esc back"));
    await h.press("n");
    await until(() => h.frame().includes("Clone GitHub repos into a new folder"));
    await h.press(ESC);
    await h.press(ESC);
    await until(() => h.frame().includes("Enter open"));
    await h.press(TAB);
    await until(() => h.frame().includes("Esc back"));
    h.ui.unmount();
  });

  it("pairing says so when no device is paired", async () => {
    const h = start("pairing");
    await until(() => h.frame().includes("No paired devices."));
    h.ui.unmount();
  });

  it("a workspace Choose closes when its workspace goes away", async () => {
    const h = start("workspaces", (ctx) => {
      seed(ctx, "a", join(root.dir(), "user", "Workspaces", "a"));
      seed(ctx, "b", join(root.dir(), "user", "Workspaces", "b"));
    });
    await until(() => h.frame().includes("> a"));
    await h.press(ENTER);
    await until(() => h.frame().includes("Up/Down choose"));
    await runJob(h.svc, "remove a", (ctx) => runCli(["workspace", "remove", "a"], ctx));
    await until(() => !h.frame().includes("Up/Down choose"));
    expect(h.frame()).not.toMatch(/\ba\s+off/);
    await until(() => h.frame().includes("Esc back"));
    h.ui.unmount();
  });

  it("the focus zone and the selected row survive a remount", async () => {
    const h = start("overview", () => undefined, undefined, "menu");
    await h.press(ENTER);
    await h.press(DOWN);
    await until(() => h.frame().includes("> Stop daemon"));
    h.ui.unmount();
    const ui = render(<App services={h.svc} initial="overview" />);
    await sleep(300);
    const f = ui.lastFrame() ?? "";
    expect(f).toContain("Esc back");
    expect(f).toContain("> Stop daemon");
    ui.unmount();
  });
});

describe("workspaces", () => {
  it("o opens a remote session, remembers last harness, and runs open <url>", async () => {
    const folder = join(root.dir(), "user", "Workspaces", "pebble");
    const h = start("workspaces", (ctx) => {
      seed(ctx, "pebble", folder);
      const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        store.runCommand("serve-both", (tx) => tx.upsert("settings", "global", { serve_claude: true, serve_agy: true }));
      } finally {
        store.close();
      }
    }, undefined, "screen", (cmd, args) => (cmd === "agy" && args[1] === "status" ? ok("Daemon status: running\nInstance name: Mac-Studio\n") : undefined));
    await until(() => h.frame().includes("pebble"));
    await h.press("o");
    await until(() => h.frame().includes("Open session in pebble"));
    // Pick Antigravity (second item) -> remembers it for next time
    await h.press(DOWN);
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().status === "ok");
    expect(h.svc.jobs.get().lines.join("\n")).toContain("Pick instance Mac-Studio");
    expect(h.svc.jobs.get().lines.join("\n")).toContain(folder);
    expect(h.runner.lines()).toContain("open https://antigravity.google.com");

    // Next press of o puts Antigravity first
    await h.press("o");
    await until(() => h.frame().includes("> Antigravity"));
    await h.press("\x1b");
    h.ui.unmount();
  });

  it("c runs CLI locally in ws.folder via suspend and constructs the right command", async () => {
    expect(localCliCommand("claude", "/w/pebble")).toEqual({ cmd: "claude", args: [], cwd: "/w/pebble" });
    expect(localCliCommand("agy", "/w/pebble")).toEqual({ cmd: "agy", args: [], cwd: "/w/pebble" });

    const folder = join(root.dir(), "user", "Workspaces", "pebble");
    const h = start("workspaces", (ctx) => seed(ctx, "pebble", folder));
    await until(() => h.frame().includes("pebble"));
    await h.press("c");
    await until(() => h.frame().includes("Run CLI in pebble"));
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().status === "ok");
    expect(h.suspended).toEqual([["claude"]]);
    h.ui.unmount();
  });

  it("Agents screen shows machine-level Serve Claude Code and Serve Antigravity switches and toggles them", async () => {
    const h = start("agents");
    await until(() => h.frame().includes("Serve Claude Code"));
    expect(h.frame()).toContain("Serve Antigravity");
    await h.press("c");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(readHostSettings(h.ctx).claude).toBe(true);
    await h.press("g");
    await until(() => h.svc.jobs.get().status === "ok");
    expect(readHostSettings(h.ctx).agy).toBe(true);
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

  it("n adds a folder without prompting for per-workspace hosts", async () => {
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
    await until(() => h.svc.jobs.get().status === "ok");
    expect(listWorkspaces(h.ctx).map((w) => w.folder)).toEqual([folder]);
    h.ui.unmount();
  });

  it("shows pending PR review signal on Workspaces and dismisses it with d", async () => {
    const h = start("workspaces", (ctx) => {
      seed(ctx, "pebble", join(root.dir(), "user", "Workspaces", "pebble"));
      const s = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        s.upsert("pr_reviews", "pebble|you/pebble|42|ic-1", {
          id: "pebble|you/pebble|42|ic-1",
          workspace: "pebble",
          repo: "you/pebble",
          pr_number: 42,
          branch: "feat/x",
          path: join(root.dir(), "user", "Workspaces", "pebble"),
          author: "alice",
          url: "https://github.com/you/pebble/pull/42#issuecomment-1",
          excerpt: "Fix typo",
          created_at: "2026-12-12T10:00:00Z",
        }, "pebble");
      } finally {
        s.close();
      }
    });
    await until(() => h.frame().includes("[1 rev]") && h.frame().includes("Review #42 @alice: Fix typo"));
    await h.press("d");
    await until(() => h.svc.jobs.get().status === "ok");
    await until(() => !h.frame().includes("[1 rev]"));
    const s = new Store({ dataDir: h.ctx.paths.data, clock: h.ctx.clock });
    try {
      expect(s.list("pr_reviews")).toEqual([]);
    } finally {
      s.close();
    }
    h.ui.unmount();
  });
});

describe("new workspace: repo picker", () => {
  const REPOS = [
    { id: "me/old", name: "old", owner: "me", private: false, default_branch: "main", updated_at: "2026-12-05T00:00:00Z", pushed_at: "2026-01-01T00:00:00Z" },
    { id: "me/pebble-app", name: "pebble-app", owner: "me", private: true, default_branch: "main", updated_at: "2026-12-01T00:00:00Z", pushed_at: "2026-12-01T00:00:00Z" },
    { id: "org/tools", name: "tools", owner: "org", owner_type: "Organization", private: false, default_branch: "main", updated_at: "2026-06-01T00:00:00Z", pushed_at: "2026-06-01T00:00:00Z" },
  ];
  const world = (over: (cmd: string, args: readonly string[]) => ReturnType<typeof ok> | undefined = () => undefined) =>
    fakeRunner((cmd, args) => {
      const o = over(cmd, args);
      if (o) return o;
      if (cmd === "gh" && args[0] === "api" && args[1] === "user") return ok("me\n");
      if (cmd === "gh" && args[0] === "api" && args.some((a) => a.startsWith("user/repos"))) return ok(REPOS.map((r) => JSON.stringify(r)).join("\n"));
      return healthyMac(cmd, args, {});
    });
  const open = async (runner: ReturnType<typeof world>, size?: Size) => {
    const root0 = root.dir();
    const h = (() => {
      const ctx = makeCtx(root0, runner);
      const suspended: string[][] = [];
      const svc = makeServices(ctx, { jobs: createJobs(), suspend: async (cmd, args) => (suspended.push([cmd, ...args]), { ok: true, message: "" }), exit: () => undefined });
      const ui = render(<App services={svc} initial="workspaces" {...(size ? { size } : {})} focus="screen" />);
      const frame = () => ui.lastFrame() ?? "";
      const press = async (keys: string): Promise<void> => {
        ui.stdin.write(keys);
        await sleep(60);
      };
      return { ctx, svc, ui, frame, press, runner };
    })();
    await until(() => h.frame().includes("No workspaces"));
    await h.press("n");
    await h.press(ENTER);
    await until(() => h.frame().includes("Filter:"));
    return h;
  };
  /** Answer "no" to each host question until the job ends. */
  const finish = async (h: { svc: Services; press: (k: string) => Promise<void> }) => {
    for (let i = 0; i < 100 && ["idle", "running"].includes(h.svc.jobs.get().status); i++) {
      if (h.svc.jobs.get().prompt) await h.press("n");
      else await sleep(25);
    }
  };
  const save = (name: string, text: string) => {
    const dir = process.env["OASIS_TUI_FRAMES_DIR"];
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), text + "\n");
  };

  it("lists newest-pushed first, filters as you type, picks with Enter, names the workspace after the repo", async () => {
    const h = await open(world(), { rows: 24, cols: 80 });
    await until(() => h.frame().includes("me/pebble-app"));
    const f = h.frame();
    expect(f.indexOf("me/pebble-app")).toBeLessThan(f.indexOf("org/tools"));
    expect(f.indexOf("org/tools")).toBeLessThan(f.indexOf("me/old"));
    expect(f).toContain("Type owner/name");
    await h.press("too");
    await until(() => !h.frame().includes("me/old"));
    expect(h.frame()).toContain("org/tools");
    expect(h.frame()).not.toContain("me/pebble-app");
    save("picker-filter.txt", h.frame());
    await h.press(ENTER);
    await until(() => h.frame().includes("Name: tools"));
    await h.press(ENTER);
    await finish(h);
    expect(h.runner.lines()).toContain("gh repo fork org/tools --clone");
    h.ui.unmount();
  });

  it("Space marks several repos; Enter takes the marked ones", async () => {
    const h = await open(world());
    await until(() => h.frame().includes("me/pebble-app"));
    await h.press(" ");
    await h.press(DOWN);
    await h.press(DOWN);
    await h.press(" ");
    expect(h.frame()).toContain("[x] me/pebble-app");
    await h.press(ENTER);
    await until(() => h.frame().includes("Name: pebble-app"));
    await h.press(ENTER);
    await finish(h);
    const clones = h.runner.lines().filter((l) => l.startsWith("gh repo clone"));
    expect(clones).toEqual(["gh repo clone me/pebble-app pebble-app", "gh repo clone me/old old"]);
    h.ui.unmount();
  });

  it("Type owner/name keeps the manual path", async () => {
    const h = await open(world());
    await until(() => h.frame().includes("Type owner/name"));
    await h.press(DOWN);
    await h.press(DOWN);
    await h.press(DOWN);
    await h.press(ENTER);
    await until(() => h.frame().includes("Repos (owner/name"));
    await h.press("x/y");
    await h.press(ENTER);
    await until(() => h.frame().includes("Name: y"));
    h.ui.unmount();
  });

  it("says when gh is not signed in", async () => {
    const h = await open(world((cmd, args) => (cmd === "gh" ? bad("not logged in", 1) : undefined)));
    await until(() => h.frame().includes("gh is not signed in"));
    expect(h.frame()).toContain("Type owner/name");
    h.ui.unmount();
  });

  it("shows Loading repos until gh answers, then the list", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const base = world();
    const held = { ...base, run: async (cmd: string, args: readonly string[], opts?: Parameters<typeof base.run>[2]) => (cmd === "gh" && (await gate), base.run(cmd, args, opts)) };
    const h = await open(held);
    await until(() => h.frame().includes("Loading repos…"));
    expect(h.frame()).not.toContain("me/pebble-app");
    release();
    await until(() => h.frame().includes("me/pebble-app"));
    expect(h.frame()).not.toContain("Loading repos…");
    h.ui.unmount();
  });

  it("a finished create with agy missing: workspace is created without prompting", async () => {
    const h = await open(world((cmd) => (cmd === "agy" ? absent : undefined)), { rows: 24, cols: 80 });
    await until(() => h.frame().includes("me/pebble-app"));
    await h.press(ENTER);
    await until(() => h.frame().includes("Name: pebble-app"));
    await h.press(ENTER);
    await until(() => h.svc.jobs.get().status === "ok");
    expect(listWorkspaces(h.ctx).map((w) => w.id)).toEqual(["pebble-app"]);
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

/** A job that waits until `release` is called. */
function blockingJob(h: Harness, title = "Long job"): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  void runJob(h.svc, title, async (ctx) => {
    ctx.io.say("working");
    await gate;
    return true;
  });
  return release;
}

describe("80x24", () => {
  const SMALL = { rows: 24, cols: 80 };
  const fits = (frame: string) => {
    const lines = frame.split("\n");
    expect(lines.length).toBeLessThanOrEqual(24);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(80);
    expect(lines[0]).toContain("oasis");
    expect(frame).toContain("9 Logs");
    expect(lines.at(-1)).toMatch(/q quit/);
  };

  it("overview keeps the header, nav and legend, and scrolls the doctor list", async () => {
    const h = start("overview", () => undefined, SMALL);
    await until(() => h.frame().includes("PgUp/PgDn"));
    fits(h.frame());
    expect(h.frame()).not.toContain("Disk");
    for (let i = 0; i < 20; i++) await h.press("\x1B[6~");
    await until(() => h.frame().includes("Disk"));
    fits(h.frame());
    h.ui.unmount();
  });

  it("workspaces with many rows show a window around the selection", async () => {
    const h = start(
      "workspaces",
      (ctx) => {
        for (let i = 0; i < 30; i++) seed(ctx, `ws-${String(i).padStart(2, "0")}`, join(root.dir(), "user", "Workspaces", `ws-${i}`));
      },
      SMALL,
    );
    await until(() => h.frame().includes("ws-00"));
    fits(h.frame());
    expect(h.frame()).toMatch(/1-\d+ of 32/);
    for (let i = 0; i < 29; i++) await h.press(DOWN);
    await until(() => h.frame().includes("ws-29"));
    expect(h.frame()).not.toContain("ws-00");
    fits(h.frame());
    h.ui.unmount();
  });

  it("follows a resize", async () => {
    const runner = fakeRunner(healthyMac);
    const svc = makeServices(makeCtx(root.dir(), runner));
    const ui = render(<App services={svc} initial="setup" size={{ rows: 40, cols: 100 }} />);
    await sleep(100);
    ui.rerender(<App services={svc} initial="setup" size={SMALL} />);
    await sleep(100);
    fits(ui.lastFrame() ?? "");
    ui.unmount();
  });
});

describe("jobs and quitting", () => {
  it("q while a job runs asks first; no keeps the TUI, yes quits", async () => {
    const h = start("skills");
    const release = blockingJob(h);
    await until(() => h.frame().includes("running: Long job"));
    await h.press("q");
    await until(() => h.frame().includes("Quit and stop it? [y/N]"));
    expect(h.exited()).toBe(false);
    await h.press("n");
    await until(() => h.frame().includes("Skills"));
    expect(h.exited()).toBe(false);
    await h.press("q");
    await until(() => h.frame().includes("[y/N]"));
    await h.press("y");
    expect(h.exited()).toBe(true);
    release();
    h.ui.unmount();
  });

  it("Ctrl+C while a job runs asks too; a second Ctrl+C quits", async () => {
    const h = start("skills");
    const release = blockingJob(h);
    await until(() => h.frame().includes("running: Long job"));
    await h.press("\x03");
    await until(() => h.frame().includes("[y/N]"));
    expect(h.exited()).toBe(false);
    await h.press("\x03");
    expect(h.exited()).toBe(true);
    release();
    h.ui.unmount();
  });

  it("a second job while one runs is refused, and says so", async () => {
    const h = start("skills");
    const release = blockingJob(h);
    await until(() => h.frame().includes("running: Long job"));
    await h.press("c");
    await until(() => h.frame().includes("A job is already running: Long job"));
    expect(h.runner.calls.some((c) => c.cmd === "bash")).toBe(false);
    release();
    h.ui.unmount();
  });

  it("a finished job leaves the pane on a screen switch; a running one stays, labelled with its screen", async () => {
    const h = start("skills");
    await h.press("c");
    await until(() => h.frame().includes("Skills: check"));
    await h.press("2");
    await until(() => h.frame().includes("Agent hosts"));
    expect(h.frame()).not.toContain("Skills: check");
    await h.press("6");
    const release = blockingJob(h);
    await until(() => h.frame().includes("Long job"));
    await h.press("2");
    await until(() => h.frame().includes("from Skills"));
    release();
    h.ui.unmount();
  });

  it("stopChildren ends what the real runner started", async () => {
    const run = realRunner.run("sleep", ["30"]);
    await sleep(100);
    expect(stopChildren()).toBe(1);
    const r = await run;
    expect(r.code).not.toBe(0);
    expect(stopChildren()).toBe(0);
  });

  it("Factory screen renders, cycles sandbox/concurrency/auto-merge, and loads open GitHub issues", async () => {
    const folder = join(root.dir(), "user", "Workspaces", "pebble");
    const h = start("factory", (ctx) => {
      mkdirSync(folder, { recursive: true });
      const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
      try {
        store.upsert("workspaces", "pebble", {
          id: "pebble",
          name: "pebble",
          folder,
          repos: [{ id: "me/pebble", workspace: "pebble", path: folder, check: null, default_branch: "main" }],
          archived: false,
          managed: false,
        }, "pebble");
      } finally {
        store.close();
      }
    }, undefined, "screen", (cmd, args) => {
      if (cmd === "gh" && args[0] === "issue" && args[1] === "list") {
        return ok(JSON.stringify([{ number: 12, title: "Add dark mode" }]));
      }
      return undefined;
    });
    await until(() => h.frame().includes("pebble / me/pebble"));
    expect(h.frame()).toContain("pebble / me/pebble");
    expect(h.frame()).toContain("sandbox=seatbelt");
    await h.press("b");
    await until(() => h.frame().includes("sandbox=docker"));
    await h.press("c");
    await until(() => h.frame().includes("concurrency=3"));
    await h.press("a");
    await until(() => h.frame().includes("auto-merge=off"));
    await h.press("r");
    await until(() => h.frame().includes("#12  Add dark mode"));
    h.ui.unmount();
  });

  it("adapts shell layout to narrow viewports (< 72 cols) with compact top nav", async () => {
    const h = start("overview", (ctx) => seed(ctx, "pebble", join(root.dir(), "user", "Workspaces", "pebble")), { rows: 24, cols: 60 });
    await until(() => h.frame().includes("Doctor"));
    expect(h.frame()).toContain("1:Overview");
    expect(h.frame()).toContain("0:Factory");
    h.ui.unmount();
  });
});
