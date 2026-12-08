// CLI tests. Every program runs through a fake Runner and every path sits under a temp dir:
// no real launchctl, pmset, brew, gh or git clone, and nothing touches the real home.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.ts";
import { agyUsageOk, blockingFailures, checkNode, fixesFor, runChecks } from "./checks.ts";
import { defaultConfig, readConfig, writeConfig } from "./config.ts";
import { listWorkspaces } from "./wsStore.ts";
import { Store } from "../store/index.ts";
import type { CliContext } from "./context.ts";
import { startDaemon } from "../daemon/daemon.ts";
import { runDoctor } from "./doctor.ts";
import { healPlists, jobEnv, plistContent } from "./launchd.ts";
import { COMMAND_HELP } from "./help.ts";
import { runCli } from "./main.ts";
import { realRunner } from "./runner.ts";
import { stableNodePath } from "./stableNode.ts";
import { runSetup, SETUP_STEPS } from "./setup.ts";
import { BACKUP_SUFFIX, trustAgyWorkspace, trustClaudeWorkspace } from "./trust.ts";
import { absent, bad, fakeRunner, healthyMac, makeCtx, ok, scriptedIo, tmpRoot } from "./testkit.ts";
import { claudeLabel } from "./paths.ts";

const root = tmpRoot();
/** The Claude host label in this test's temp home. */
const label = (workspace: string) => claudeLabel(makeCtx(root.dir(), fakeRunner()).paths, workspace);
/** A workspace in the daemon's store, as the daemon would have written it. */
function seed(ctx: CliContext, id: string, folder: string, hosts: { claude?: boolean; agy?: boolean } = {}, repos: string[] = []): void {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    store.upsert("workspaces", id, { id, name: id, folder, repos: repos.map((path) => ({ id: `me/${path.split("/").pop()}`, workspace: id, path, check: null, default_branch: "main" })), archived: false, managed: false, hosts }, id);
  } finally {
    store.close();
  }
}
const read = (f: string) => JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;

describe("args", () => {
  it("--repo takes every token to the next flag", () => {
    const a = parseArgs(["workspace", "new", "demo", "--repo", "me/a", "x/b", "--create", "me/c", "--public"]);
    expect(a.positional).toEqual(["workspace", "new", "demo"]);
    expect(a.flags.get("--repo")).toEqual(["me/a", "x/b"]);
    expect(a.flags.get("--create")).toEqual(["me/c"]);
    expect(a.flags.get("--public")).toBe(true);
  });
});

describe("checks", () => {
  it("node version gate", () => {
    expect(checkNode("v25.1.0").status).toBe("ok");
    expect(checkNode("v22.0.0").status).toBe("missing");
  });
  it("agy sign-in needs the usage line", () => {
    expect(agyUsageOk(JSON.stringify({ status: "SUCCESS", response: "Limit Remaining: 9" }))).toBe(true);
    expect(agyUsageOk("{}")).toBe(false);
  });
  it("a healthy Mac passes", async () => {
    const r = await runChecks(fakeRunner(healthyMac), "v25.0.0", root.dir());
    expect(r.map((c) => c.status)).toEqual(r.map(() => "ok"));
    expect(blockingFailures(r)).toEqual([]);
  });
  it("fixes follow the failures; installs need brew", async () => {
    const r = await runChecks(
      fakeRunner((cmd, a) => (["gh", "tailscale", "claude", "agy"].includes(cmd) || cmd.endsWith("/Tailscale") ? absent : healthyMac(cmd, a, {}))),
      "v25.0.0",
      root.dir(),
    );
    expect(fixesFor(r).map((f) => f.id)).toEqual(["install-gh", "install-tailscale", "install-claude", "install-agy"]);
    const noBrew = await runChecks(fakeRunner((cmd, a) => (cmd === "brew" || cmd === "gh" ? absent : healthyMac(cmd, a, {}))), "v25.0.0", root.dir());
    expect(fixesFor(noBrew)).toEqual([]);
  });
  it("Claude and Antigravity install as CLIs with the native installers, no brew needed, no app", async () => {
    const r = await runChecks(fakeRunner((cmd, a) => (cmd === "brew" || cmd === "claude" || cmd === "agy" ? absent : healthyMac(cmd, a, {}))), "v25.0.0", root.dir());
    const fixes = fixesFor(r);
    expect(fixes.map((f) => [f.id, f.cmd, f.args.join(" "), f.timeoutMs])).toEqual([
      ["install-claude", "bash", "-c set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash", 300_000],
      ["install-agy", "bash", "-c set -o pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash", 300_000],
    ]);
    expect(r.find((c) => c.id === "agy")?.hint).toBe("Run: curl -fsSL https://antigravity.google/cli/install.sh | bash");
    expect(JSON.stringify(r)).not.toMatch(/cask antigravity|comes with the app|npm i -g/);
  });
  it("finds a CLI in ~/.local/bin when PATH has none; the CLI alone is installed", async () => {
    const home = root.dir();
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    for (const n of ["claude", "agy"]) writeFileSync(join(home, ".local", "bin", n), "");
    const runner = fakeRunner((cmd, a) => (cmd === "claude" || cmd === "agy" ? absent : cmd.startsWith(join(home, ".local", "bin")) ? (cmd.endsWith("agy") ? healthyMac("agy", a, {}) : ok('{"loggedIn":true}')) : healthyMac(cmd, a, {})));
    const r = await runChecks(runner, "v25.0.0", home);
    expect(r.filter((c) => c.id === "claude" || c.id === "agy").map((c) => c.status)).toEqual(["ok", "ok"]);
    expect(runner.calls.some((c) => c.cmd === join(home, ".local", "bin", "agy"))).toBe(true);
    expect(fixesFor(r)).toEqual([]);
  });
});

describe("config", () => {
  it("round trips and keeps unknown keys; a damaged file throws", () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    expect(readConfig(ctx.paths)).toEqual(defaultConfig());
    writeConfig(ctx.paths, { ...defaultConfig(), claudePermissionMode: "plan" });
    expect(readConfig(ctx.paths)).toMatchObject({ claudePermissionMode: "plan" });
    writeFileSync(ctx.paths.configFile, "{nope");
    expect(() => readConfig(ctx.paths)).toThrow(/not valid JSON/);
  });
});

describe("plist", () => {
  it("renders a keep-alive job and escapes values", () => {
    const x = plistContent({ label: "dev.oasis.claude.w", args: ["/usr/bin/env", "claude", "a&b"], workingDirectory: "/w", runAtLoad: true, keepAlive: true, throttleInterval: 30, logFile: "/l.log", env: { PATH: "/bin" } });
    expect(x).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(x).toContain("<key>ThrottleInterval</key>\n  <integer>30</integer>");
    expect(x).toContain("<string>a&amp;b</string>");
    expect(x).toContain("<key>WorkingDirectory</key>\n  <string>/w</string>");
    expect(x).not.toContain("StartInterval");
  });
});

describe("trust files", () => {
  it("claude: marks the folder trusted, keeps other keys, writes a backup", () => {
    const f = join(root.dir(), ".claude.json");
    writeFileSync(f, JSON.stringify({ numStartups: 3, projects: { "/other": { allowedTools: ["x"] } } }));
    expect(trustClaudeWorkspace(f, "/w/one")).toBe(true);
    expect(read(f)).toEqual({ numStartups: 3, projects: { "/other": { allowedTools: ["x"] }, "/w/one": { hasTrustDialogAccepted: true } } });
    expect(read(f + BACKUP_SUFFIX)).toEqual({ numStartups: 3, projects: { "/other": { allowedTools: ["x"] } } });
    expect(trustClaudeWorkspace(f, "/w/one")).toBe(false);
  });
  it("claude: keeps the existing keys of the project entry; a missing file is created without a backup", () => {
    const f = join(root.dir(), "new", ".claude.json");
    expect(trustClaudeWorkspace(f, "/w")).toBe(true);
    expect(existsSync(f + BACKUP_SUFFIX)).toBe(false);
    writeFileSync(f, JSON.stringify({ projects: { "/w": { allowedTools: ["a"], hasTrustDialogAccepted: false } } }));
    trustClaudeWorkspace(f, "/w");
    expect(read(f)).toEqual({ projects: { "/w": { allowedTools: ["a"], hasTrustDialogAccepted: true } } });
  });
  it("keeps a 0600 file 0600, and the backup too", () => {
    const f = join(root.dir(), "private.json");
    writeFileSync(f, JSON.stringify({ a: 1 }), { mode: 0o600 });
    chmodSync(f, 0o600);
    expect(trustClaudeWorkspace(f, "/w")).toBe(true);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(f + BACKUP_SUFFIX).mode & 0o777).toBe(0o600);
  });
  it("a file that is not JSON is left alone", () => {
    const f = join(root.dir(), "bad.json");
    writeFileSync(f, "{oops");
    expect(() => trustClaudeWorkspace(f, "/w")).toThrow(/not valid JSON/);
    expect(readFileSync(f, "utf8")).toBe("{oops");
  });
  it("agy: appends to trustedWorkspaces once", () => {
    const f = join(root.dir(), "g", "settings.json");
    mkdirSync(join(root.dir(), "g"));
    writeFileSync(f, JSON.stringify({ theme: "dark", trustedWorkspaces: ["/a"] }));
    expect(trustAgyWorkspace(f, "/b")).toBe(true);
    expect(trustAgyWorkspace(f, "/b")).toBe(false);
    expect(read(f)).toEqual({ theme: "dark", trustedWorkspaces: ["/a", "/b"] });
    expect(read(f + BACKUP_SUFFIX)).toEqual({ theme: "dark", trustedWorkspaces: ["/a"] });
  });
});

describe("oasis workspace", () => {
  const ghWorld = fakeRunner((cmd, args) => {
    if (cmd === "gh" && args[0] === "api" && args[1] === "user") return ok("me\n");
    if (cmd === "gh" && args[0] === "api" && args[1] === "user/orgs") return ok("my-org\n");
    return healthyMac(cmd, args, {});
  });

  it("new: clones what the owner owns, forks the rest, registers and starts the host", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), ghWorld, io);
    writeConfig(ctx.paths, { ...defaultConfig(), hosts: { claude: true, agy: true } });
    const code = await runCli(["workspace", "new", "My Demo", "--repo", "me/mine", "my-org/team", "other/theirs"], ctx);
    expect(code).toBe(0);
    const folder = join(ctx.paths.workspaces, "my-demo");
    const gh = ghWorld.calls.filter((c) => c.cmd === "gh" && c.args[0] === "repo");
    expect(gh.map((c) => c.args.join(" "))).toEqual(["repo clone me/mine mine", "repo clone my-org/team team", "repo fork other/theirs --clone"]);
    expect(gh[2]!.opts.cwd).toBe(folder);
    expect(listWorkspaces(ctx).map((w) => [w.id, w.folder, w.hosts])).toEqual([["my-demo", folder, { claude: true, agy: true }]]);
    expect(read(ctx.paths.claudeJson)).toMatchObject({ projects: { [folder]: { hasTrustDialogAccepted: true } } });
    expect(read(ctx.paths.agySettings)).toEqual({ trustedWorkspaces: [folder] });
    const plist = readFileSync(join(ctx.paths.launchAgents, `${label("my-demo")}.plist`), "utf8");
    expect(plist).toContain("<string>--spawn</string>\n    <string>same-dir</string>");
    expect(plist).toContain("<string>acceptEdits</string>");
    expect(ghWorld.lines().some((l) => l.startsWith("launchctl bootstrap"))).toBe(true);
  });

  it("new --create makes a private repo with gh; a clone failure removes the empty folder", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "gh" && args[1] === "clone" ? bad("not found") : cmd === "gh" && args[0] === "api" ? ok("me\n") : undefined));
    const ctx = makeCtx(root.dir(), r);
    expect(await runCli(["workspace", "new", "w", "--repo", "me/gone"], ctx)).toBe(1);
    expect(existsSync(join(ctx.paths.workspaces, "w"))).toBe(false);
    expect(listWorkspaces(ctx)).toEqual([]);
    expect(await runCli(["workspace", "new", "w2", "--create", "me/fresh"], ctx)).toBe(0);
    expect(r.lines()).toContain("gh repo create me/fresh --private --clone");
  });

  it("new refuses a bad slug and a taken name", async () => {
    const ctx = makeCtx(root.dir(), ghWorld);
    expect(await runCli(["workspace", "new", "w", "--repo", "../evil"], ctx)).toBe(1);
    expect(await runCli(["workspace", "new", "w"], ctx)).toBe(0);
    expect(await runCli(["workspace", "new", "w"], ctx)).toBe(1);
  });

  it("add registers a folder, list shows it, remove unregisters and keeps the files", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const dir = join(root.dir(), "elsewhere", "proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "f.txt"), "x");
    expect(await runCli(["workspace", "add", dir], ctx)).toBe(0);
    expect(await runCli(["workspace", "list"], ctx)).toBe(0);
    expect(io.out.join("\n")).toContain(`proj  ${dir}`);
    expect(await runCli(["workspace", "remove", "proj"], ctx)).toBe(0);
    expect(listWorkspaces(ctx)).toEqual([]);
    expect(existsSync(join(dir, "f.txt"))).toBe(true);
  });

  it("remove --delete moves a clean folder to the Trash and refuses one with local work", async () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    const clean = join(root.dir(), "clean");
    mkdirSync(clean);
    await runCli(["workspace", "add", clean], ctx);
    expect(await runCli(["workspace", "remove", "clean", "--delete"], ctx)).toBe(0);
    expect(existsSync(clean)).toBe(false);
    expect(existsSync(join(ctx.paths.trash, "clean"))).toBe(true);

    const dirty = join(root.dir(), "dirty");
    mkdirSync(dirty);
    const git = (...a: string[]) => realRunner.run("git", a, { cwd: dirty });
    await git("init", "-q");
    writeFileSync(join(dirty, "new.txt"), "work");
    await runCli(["workspace", "add", dirty], ctx);
    expect(await runCli(["workspace", "remove", "dirty", "--delete"], ctx)).toBe(1);
    expect(existsSync(dirty)).toBe(true);
    expect(listWorkspaces(ctx).map((w) => w.id)).toEqual(["dirty"]);
  });
});

describe("workspace host choice: flag, prompt, config default", () => {
  const world = () => fakeRunner((cmd, args) => (cmd === "agy" && args[1] === "status" ? ok("not running") : healthyMac(cmd, args, {})));
  const plist = (ctx: ReturnType<typeof makeCtx>, n: string) => existsSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, n)}.plist`));

  it("flags win and nothing is asked", async () => {
    const io = scriptedIo({ confirms: [true, true] });
    const r = world();
    const ctx = makeCtx(root.dir(), r, io);
    writeConfig(ctx.paths, { ...defaultConfig(), hosts: { claude: true, agy: false } });
    expect(await runCli(["workspace", "new", "a", "--no-claude", "--agy"], ctx)).toBe(0);
    expect(plist(ctx, "a")).toBe(false);
    expect(read(ctx.paths.agySettings)).toEqual({ trustedWorkspaces: [join(ctx.paths.workspaces, "a")] });
    expect(listWorkspaces(ctx)[0]!.hosts).toEqual({ agy: true });
    expect(r.lines()).toContain("agy remote-control start --name mac-mini");
    expect(io.out.join("\n")).not.toContain("?");
  });

  it("without flags it asks per agent; the config default is the default answer", async () => {
    const asked: [string, boolean | undefined][] = [];
    const io = { ...scriptedIo(), confirm: async (q: string, d?: boolean) => (asked.push([q, d]), d ?? true) };
    const ctx = makeCtx(root.dir(), world(), io);
    writeConfig(ctx.paths, { ...defaultConfig(), hosts: { claude: true, agy: false } });
    expect(await runCli(["workspace", "new", "b"], ctx)).toBe(0);
    expect(asked.map(([q, d]) => [q.includes("Claude") ? "claude" : "agy", d])).toEqual([["claude", true], ["agy", false]]);
    expect(plist(ctx, "b")).toBe(true);
    expect(existsSync(ctx.paths.agySettings)).toBe(false);
  });

  it("an answer overrides the default, add resolves the same way, a running agy is not restarted", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "agy" && args[1] === "status" ? ok("running") : healthyMac(cmd, args, {})));
    const ctx = makeCtx(root.dir(), r, scriptedIo({ confirms: [false, true] }));
    const dir = join(root.dir(), "existing");
    mkdirSync(dir);
    expect(await runCli(["workspace", "add", dir], ctx)).toBe(0);
    expect(plist(ctx, "existing")).toBe(false);
    expect(read(ctx.paths.agySettings)).toEqual({ trustedWorkspaces: [dir] });
    expect(r.lines().some((l) => l.startsWith("agy remote-control start"))).toBe(false);
  });
});

describe("workspace hosts never fail the creation", () => {
  const folderOf = (ctx: ReturnType<typeof makeCtx>, n: string) => join(ctx.paths.workspaces, n);

  it("agy not installed: its question is skipped, the workspace is made, the reason is said", async () => {
    const asked: string[] = [];
    const io = { ...scriptedIo(), confirm: async (q: string, d?: boolean) => (asked.push(q), d ?? true) };
    const r = fakeRunner((cmd, args) => (cmd === "agy" ? absent : healthyMac(cmd, args, {})));
    const ctx = makeCtx(root.dir(), r, io);
    writeConfig(ctx.paths, { ...defaultConfig(), hosts: { claude: true, agy: true } });
    expect(await runCli(["workspace", "new", "pebble"], ctx)).toBe(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Claude");
    expect(io.out).toContain("Antigravity host skipped: agy not installed (see Agents)");
    expect(listWorkspaces(ctx).map((w) => w.id)).toEqual(["pebble"]);
    expect(existsSync(folderOf(ctx, "pebble"))).toBe(true);
  });

  it("agy only in ~/.local/bin (not on PATH) counts as installed: its question is asked", async () => {
    const asked: string[] = [];
    const io = { ...scriptedIo(), confirm: async (q: string) => (asked.push(q), false) };
    const r = fakeRunner((cmd, args) => (cmd === "agy" ? absent : healthyMac(cmd, args, {})));
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(join(ctx.paths.userHome, ".local", "bin"), { recursive: true });
    writeFileSync(join(ctx.paths.userHome, ".local", "bin", "agy"), "");
    writeConfig(ctx.paths, { ...defaultConfig(), hosts: { claude: true, agy: true } });
    expect(await runCli(["workspace", "new", "pebble"], ctx)).toBe(0);
    expect(asked.some((q) => q.includes("Antigravity"))).toBe(true);
    expect(io.out.some((l) => l.startsWith("Antigravity host skipped"))).toBe(false);
  });

  it("--agy with agy missing: the host fails, the workspace stays, exit 0 with a warning", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "agy" ? absent : healthyMac(cmd, args, {})));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    expect(await runCli(["workspace", "new", "pebble", "--no-claude", "--agy"], ctx)).toBe(0);
    expect(io.out.some((l) => l.startsWith("Antigravity host skipped:") && l.includes("agy is not installed"))).toBe(true);
    const ws = listWorkspaces(ctx);
    expect(ws.map((w) => w.id)).toEqual(["pebble"]);
    expect(ws[0]!.hosts?.agy).toBeFalsy();
    expect(existsSync(folderOf(ctx, "pebble"))).toBe(true);
  });

  it("add: a failing host does not undo the registration", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "agy" ? absent : healthyMac(cmd, args, {})));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    const dir = join(root.dir(), "existing");
    mkdirSync(dir);
    expect(await runCli(["workspace", "add", dir, "--agy", "--no-claude"], ctx)).toBe(0);
    expect(listWorkspaces(ctx).map((w) => w.folder)).toEqual([dir]);
    expect(io.out.some((l) => l.startsWith("Antigravity host skipped:"))).toBe(true);
  });
});

describe("workspace commands with the daemon running", () => {
  it("send the command over the daemon's connection, so the daemon emits it and the app can see it", async () => {
    const base = makeCtx(root.dir(), fakeRunner(healthyMac));
    mkdirSync(base.paths.root, { recursive: true });
    const daemon = await startDaemon({
      dataDir: base.paths.data, workspacesRoot: base.paths.workspaces, userHome: base.paths.userHome, port: 0,
      machine: { id: "m", name: "m", host: "m", model: "Mac", version: "1" },
    });
    try {
      const seen: string[] = [];
      daemon.bus.on("state", (f) => void (f.entity === "workspace" && seen.push(f.id)));
      writeFileSync(base.paths.pidFile, `${process.pid}\n`);
      const ctx = { ...base, env: { ...base.env, OASIS_PORT: String(daemon.port) } };
      ctx.paths = { ...base.paths };
      const dir = join(root.dir(), "elsewhere");
      mkdirSync(dir);
      expect(await runCli(["workspace", "add", dir, "--no-claude", "--no-agy"], ctx)).toBe(0);
      expect(seen).toEqual(["elsewhere"]);
      expect(listWorkspaces(ctx).map((w) => w.id)).toEqual(["elsewhere"]);
      expect(existsSync(join(ctx.paths.root, "cli-token"))).toBe(true);
      expect(await runCli(["workspace", "remove", "elsewhere"], ctx)).toBe(0);
      expect(seen).toEqual(["elsewhere", "elsewhere"]);
      expect(existsSync(dir)).toBe(true);
    } finally {
      await daemon.close();
    }
  });
});

describe("oasis hosts", () => {
  it("enable claude uses worktree for a git folder and the configured permission mode; disable removes the job", async () => {
    const r = fakeRunner(healthyMac);
    const ctx = makeCtx(root.dir(), r);
    const dir = join(root.dir(), "repo");
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeConfig(ctx.paths, { ...defaultConfig(), claudePermissionMode: "plan" });
    seed(ctx, "repo", join(root.dir(), "ws"), {}, [dir]);
    expect(await runCli(["hosts", "enable", "claude", "--workspace", "repo"], ctx)).toBe(0);
    const file = join(ctx.paths.launchAgents, `${label("repo")}.plist`);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("<string>worktree</string>");
    expect(text).toContain(`<key>WorkingDirectory</key>\n  <string>${dir}</string>`);
    expect(text).toContain("<string>plan</string>");
    expect(text).toContain("<key>ThrottleInterval</key>\n  <integer>30</integer>");
    expect(readConfig(ctx.paths).hosts.claude).toBe(false);
    expect(listWorkspaces(ctx)[0]!.hosts).toEqual({ claude: true });
    expect(await runCli(["hosts", "disable", "claude", "--workspace", "repo"], ctx)).toBe(0);
    expect(listWorkspaces(ctx)[0]!.hosts).toEqual({ claude: false });
    expect(existsSync(file)).toBe(false);
  });

  it("enable again on a running host with the same plist leaves it running", async () => {
    let loaded = false;
    const r = fakeRunner((cmd, args) => {
      if (cmd === "launchctl" && args[0] === "print") return loaded ? ok() : bad("not loaded", 113);
      if (cmd === "launchctl" && args[0] === "bootstrap") return void (loaded = true), ok();
      return healthyMac(cmd, args, {});
    });
    const ctx = makeCtx(root.dir(), r);
    const dir = join(root.dir(), "repo");
    mkdirSync(join(dir, ".git"), { recursive: true });
    seed(ctx, "repo", dir);
    expect(await runCli(["hosts", "enable", "claude", "--workspace", "repo"], ctx)).toBe(0);
    r.calls.length = 0;
    expect(await runCli(["hosts", "enable", "claude", "--workspace", "repo"], ctx)).toBe(0);
    expect(r.lines().filter((l) => l.startsWith("launchctl bootout") || l.startsWith("launchctl bootstrap"))).toEqual([]);
  });

  it("a changed plist waits for bootout to finish before bootstrap", async () => {
    let printsLeft = 0; // loaded until bootout, then stays loaded for 3 more prints
    let booted = false;
    const r = fakeRunner((cmd, args) => {
      if (cmd !== "launchctl") return healthyMac(cmd, args, {});
      if (args[0] === "bootout") return void (booted = true), ok();
      if (args[0] === "print") return !booted || printsLeft-- > 0 ? ok() : bad("not loaded", 113);
      if (args[0] === "bootstrap") return printsLeft > 0 ? bad("Bootstrap failed: 5: Input/output error", 5) : ok();
      return undefined;
    });
    printsLeft = 3;
    const ctx = makeCtx(root.dir(), r);
    const dir = join(root.dir(), "repo");
    mkdirSync(join(dir, ".git"), { recursive: true });
    seed(ctx, "repo", dir);
    // bootstrap fails while the old job is still loaded, so exit 0 means it waited.
    expect(await runCli(["hosts", "enable", "claude", "--workspace", "repo"], ctx)).toBe(0);
  });

  it("without --workspace only the machine default changes", async () => {
    const r = fakeRunner(healthyMac);
    const ctx = makeCtx(root.dir(), r);
    const dir = join(root.dir(), "repo");
    mkdirSync(join(dir, ".git"), { recursive: true });
    seed(ctx, "repo", dir, { claude: true, agy: true });
    expect(await runCli(["hosts", "disable", "claude"], ctx)).toBe(0);
    expect(await runCli(["hosts", "disable", "agy"], ctx)).toBe(0);
    expect(readConfig(ctx.paths).hosts).toEqual({ claude: false, agy: false });
    expect(listWorkspaces(ctx)[0]!.hosts).toEqual({ claude: true, agy: true });
    expect(await runCli(["hosts", "enable", "claude"], ctx)).toBe(0);
    expect(readConfig(ctx.paths).hosts.claude).toBe(true);
    expect(existsSync(join(ctx.paths.launchAgents, `${label("repo")}.plist`))).toBe(false);
    expect(r.lines().filter((l) => l.startsWith("agy remote-control start") || l.startsWith("agy remote-control stop") || l.startsWith("launchctl bootstrap"))).toEqual([]);
  });

  it("agy enable and disable for a workspace wrap `agy remote-control`", async () => {
    let started = false;
    const r = fakeRunner((cmd, args) => {
      if (cmd !== "agy") return undefined;
      if (args[1] === "start") started = true;
      return args[1] === "status" ? ok(started ? "Daemon status: running" : "Daemon status: not running") : undefined;
    });
    const ctx = makeCtx(root.dir(), r);
    seed(ctx, "repo", join(root.dir(), "repo"));
    await runCli(["hosts", "enable", "agy", "--workspace", "repo"], ctx);
    await runCli(["hosts", "status", "agy"], ctx);
    await runCli(["hosts", "disable", "agy", "--workspace", "repo"], ctx);
    expect(r.lines()).toEqual(["agy remote-control status", "agy remote-control start --name mac-mini", "agy remote-control status", "agy remote-control stop"]);
    expect(listWorkspaces(ctx)[0]!.hosts).toEqual({ agy: false });
  });
});

describe("oasis skills", () => {
  it("passes mode and repo to the linker with HOME set to the user home", async () => {
    const r = fakeRunner();
    const ctx = makeCtx(root.dir(), r);
    await runCli(["skills", "--check", "--repo", "/some/skills"], ctx);
    await runCli(["skills"], ctx);
    await runCli(["skills", "--uninstall"], ctx);
    expect(r.calls.map((c) => c.args.slice(1))).toEqual([["--check"], [], ["--uninstall"]]);
    expect(r.calls.every((c) => c.cmd === "bash" && c.args[0]!.endsWith("daemon/scripts/skills-link.sh"))).toBe(true);
    expect(r.calls[0]!.opts.env).toMatchObject({ HOME: ctx.paths.userHome, OASIS_SKILLS_REPO: "/some/skills" });
    expect(r.calls[1]!.opts.env).toMatchObject({ OASIS_SKILLS_REPO: join(ctx.paths.userHome, "skills") });
  });

  it("the linker itself: --check fails before install and passes after, in a temp HOME", async () => {
    const home = join(root.dir(), "home");
    const repo = join(root.dir(), "skills-repo");
    for (const [d, files] of [["brain", ["SKILL.md", "AGENTS.md", "claude.md", "gemini.md", "codex.md"]], ["delivery", ["SKILL.md"]]] as const) {
      mkdirSync(join(repo, d), { recursive: true });
      for (const f of files) writeFileSync(join(repo, d, f), `${d} ${f}\n`);
    }
    mkdirSync(home);
    const ctx = makeCtx(root.dir(), realRunner, scriptedIo(), { paths: { ...makeCtx(root.dir(), realRunner).paths, userHome: home } });
    const run = (mode: string) => runCli(["skills", mode, "--repo", repo], ctx);
    expect(await run("--check")).toBe(1);
    expect(await run("install")).toBe(0);
    expect(existsSync(join(home, ".claude", "skills", "delivery", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8")).toContain("brain/AGENTS.md");
    expect(await run("--check")).toBe(0);
    expect(await run("--uninstall")).toBe(0);
    expect(existsSync(join(home, ".claude", "skills", "delivery"))).toBe(false);
  });
});

describe("oasis skills: old real folders and old markers", () => {
  const setupRepo = () => {
    const home = join(root.dir(), "home");
    const repo = join(root.dir(), "skills-repo");
    for (const [d, files] of [["brain", ["SKILL.md", "AGENTS.md", "claude.md", "gemini.md", "codex.md"]], ["delivery", ["SKILL.md"]]] as const) {
      mkdirSync(join(repo, d), { recursive: true });
      for (const f of files) writeFileSync(join(repo, d, f), `${d} ${f}\n`);
    }
    mkdirSync(home);
    const ctx = makeCtx(root.dir(), realRunner, scriptedIo(), { paths: { ...makeCtx(root.dir(), realRunner).paths, userHome: home } });
    return { home, ctx, run: (mode: string) => runCli(["skills", mode, "--repo", repo], ctx) };
  };

  it("backs up a real folder that shadows a repo skill, outside the skills folders; uninstall restores it", async () => {
    const { home, ctx, run } = setupRepo();
    const oldHome = join(home, ".agents", "skills", "delivery");
    const oldClaude = join(home, ".claude", "skills", "delivery");
    const mine = join(home, ".agents", "skills", "mine");
    for (const [d, t] of [[oldHome, "old home"], [oldClaude, "old claude"], [mine, "mine"]] as const) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "SKILL.md"), t);
    }
    const io = scriptedIo();
    expect(await runCli(["skills", "--check", "--repo", join(root.dir(), "skills-repo")], { ...ctx, io })).toBe(1);
    expect(io.out.join("\n")).toContain(`${oldHome}: old real folder shadows the repo skill. Fix: oasis skills`);
    expect(await run("install")).toBe(0);
    expect(lstatSync(oldHome).isSymbolicLink()).toBe(true);
    expect(lstatSync(oldClaude).isSymbolicLink()).toBe(true);
    expect(lstatSync(mine).isSymbolicLink()).toBe(false);
    const backups = join(home, ".agents", "skills-backup");
    const stamp = readdirSync(backups)[0]!;
    expect(readFileSync(join(backups, stamp, ".agents_skills", "delivery", "SKILL.md"), "utf8")).toBe("old home");
    expect(readFileSync(join(backups, stamp, ".claude_skills", "delivery", "SKILL.md"), "utf8")).toBe("old claude");
    expect(await run("--check")).toBe(0);
    expect(await run("install")).toBe(0);
    expect(readdirSync(backups)).toHaveLength(1);
    expect(await run("--uninstall")).toBe(0);
    expect(readFileSync(join(oldHome, "SKILL.md"), "utf8")).toBe("old home");
    expect(readFileSync(join(oldClaude, "SKILL.md"), "utf8")).toBe("old claude");
    expect(readFileSync(join(mine, "SKILL.md"), "utf8")).toBe("mine");
  });

  it.each([
    ["~/.claude/skills -> repo", ".claude/skills"],
    ["~/.agents/skills -> repo", ".agents/skills"],
  ])("a skills dir symlinked into the repo (%s): the repo stays intact", async (_n, rel) => {
    const { home, ctx, run } = setupRepo();
    const repo = join(root.dir(), "skills-repo");
    mkdirSync(join(home, dirname(rel)), { recursive: true });
    symlinkSync(repo, join(home, rel));
    const before = readdirSync(repo).sort();
    expect(await run("install")).toBe(0);
    expect(readdirSync(repo).sort()).toEqual(before);
    expect(readFileSync(join(repo, "delivery", "SKILL.md"), "utf8")).toBe("delivery SKILL.md\n");
    expect(existsSync(join(home, ".agents", "skills-backup"))).toBe(false);
    expect(readdirSync(repo, { recursive: true }).some((f) => lstatSync(join(repo, String(f))).isSymbolicLink())).toBe(false);
    const io = scriptedIo();
    await runCli(["skills", "--check", "--repo", repo], { ...ctx, io });
    expect(io.out.join("\n")).not.toContain("shadows the repo skill");
    expect(await run("--uninstall")).toBe(0);
    expect(readdirSync(repo).sort()).toEqual(before);
  });

  it("uninstall restores the newest of two backups of the same path", async () => {
    const { home, run } = setupRepo();
    const f = join(home, ".agents", "skills", "delivery");
    const put = (t: string) => (mkdirSync(f, { recursive: true }), writeFileSync(join(f, "SKILL.md"), t));
    put("first");
    await run("install");
    rmSync(f);
    await new Promise((r) => setTimeout(r, 1100));
    put("second");
    await run("install");
    expect(readdirSync(join(home, ".agents", "skills-backup"))).toHaveLength(2);
    await run("--uninstall");
    expect(readFileSync(join(f, "SKILL.md"), "utf8")).toBe("second");
  });

  it("recognises the old generated marker and restores old .pre-agent-kit backups on uninstall", async () => {
    const { home, run } = setupRepo();
    const claudeMd = join(home, ".claude", "CLAUDE.md");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(claudeMd, "<!-- agent-kit: generated, edit ~/x -->\n");
    writeFileSync(`${claudeMd}.pre-agent-kit`, "mine\n");
    expect(await run("install")).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toContain("oasis skills: generated");
    expect(readFileSync(`${claudeMd}.pre-agent-kit`, "utf8")).toBe("mine\n");
    expect(await run("--uninstall")).toBe(0);
    expect(readFileSync(claudeMd, "utf8")).toBe("mine\n");
  });

  it("a real CLAUDE.md is backed up as .pre-oasis and restored", async () => {
    const { home, run } = setupRepo();
    const claudeMd = join(home, ".claude", "CLAUDE.md");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(claudeMd, "mine\n");
    await run("install");
    expect(readFileSync(`${claudeMd}.pre-oasis`, "utf8")).toBe("mine\n");
    await run("--uninstall");
    expect(readFileSync(claudeMd, "utf8")).toBe("mine\n");
  });
});

describe("oasis update", () => {
  it("updates a CLI that lives only in ~/.local/bin", async () => {
    const r = fakeRunner((cmd) => (cmd === "claude" || cmd === "agy" ? absent : undefined));
    const ctx = makeCtx(root.dir(), r);
    const local = join(ctx.paths.userHome, ".local", "bin");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "agy"), "");
    await runCli(["update", "--no-fetch"], ctx);
    expect(r.lines()).toContain(`${join(local, "agy")} update`);
  });

  it("job PATH always has ~/.local/bin, even before the CLI is installed", () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    const local = join(ctx.paths.userHome, ".local", "bin");
    expect(jobEnv(ctx).PATH).toBe(`/usr/bin:/bin:${local}`);
    expect(jobEnv({ ...ctx, env: { ...ctx.env, PATH: `/usr/bin:${local}` } }).PATH).toBe(`/usr/bin:${local}`);
  });

  it("setup runs the native installers through the runner, with a 5 minute limit", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "claude" || cmd === "agy" ? absent : healthyMac(cmd, a, {})));
    const ctx = makeCtx(root.dir(), r, scriptedIo({ confirms: [true, true] }));
    await SETUP_STEPS[0]!.run(ctx, {});
    const bash = r.calls.filter((c) => c.cmd === "bash");
    expect(bash.map((c) => c.args[1])).toEqual([
      "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash",
      "set -o pipefail; curl -fsSL https://antigravity.google/cli/install.sh | bash",
    ]);
    expect(bash.every((c) => c.opts.timeoutMs === 300_000)).toBe(true);
  });

  it("setup shows the last 5 lines of installer output when it fails", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "claude" || cmd === "agy" ? absent : cmd === "bash" ? { code: 22, stdout: "o1\no2", stderr: "e1\ne2\ne3\ne4\ne5" } : healthyMac(cmd, a, {})));
    const io = scriptedIo({ confirms: [true, false] });
    await SETUP_STEPS[0]!.run(makeCtx(root.dir(), r, io), {});
    const text = io.out.join("\n");
    expect(text).toContain("install-claude: failed (exit 22)");
    expect(text).toContain("e5");
    expect(text).toContain("e1");
    expect(text).not.toContain("o2");
  });

  it("--schedule on writes the daily LaunchAgent, off removes it", async () => {
    const r = fakeRunner();
    const ctx = makeCtx(root.dir(), r);
    const file = join(ctx.paths.launchAgents, "dev.oasis.update.plist");
    expect(await runCli(["update", "--schedule", "on"], ctx)).toBe(0);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("<key>StartCalendarInterval</key>");
    expect(text).toContain("<string>update</string>");
    expect(r.lines().some((l) => l.startsWith("launchctl bootstrap gui/501"))).toBe(true);
    expect(await runCli(["update", "--schedule", "off"], ctx)).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(await runCli(["update", "--schedule", "maybe"], ctx)).toBe(1);
  });

  it("runs every step; a failed step gives exit 1 and the others still run", async () => {
    const r = fakeRunner((cmd, args) => {
      if (cmd === "brew" && args[0] === "list") return args[2] === "gh" ? bad("", 1) : ok();
      if (cmd === "brew" && args[0] === "upgrade") return args[2] === "git" ? bad("conflict") : ok();
      if (cmd === "agy") return absent;
      return undefined;
    });
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(join(ctx.paths.userHome, "skills", ".git"), { recursive: true });
    expect(await runCli(["update", "--no-fetch"], ctx)).toBe(1);
    const lines = r.lines();
    expect(lines).toContain("brew upgrade --formula node");
    expect(lines).not.toContain("brew upgrade --formula gh");
    expect(lines).toContain("brew upgrade --cask tailscale");
    expect(lines).toContain("claude update");
    expect(lines).toContain(`git -c credential.helper= -c credential.helper=!gh auth git-credential -C ${join(ctx.paths.userHome, "skills")} pull --ff-only`);
    expect(lines.some((l) => l.startsWith("bash ") && l.includes("skills-link.sh"))).toBe(true);
    const text = io.out.join("\n");
    expect(text).toContain("brew upgrade failed: git (conflict)");
    expect(text).toContain("agy: not installed, skipped");
    expect(text).toContain("build left no");
  });
});

describe("oasis update: node path, git, brew", () => {
  const skillsDir = (ctx: CliContext) => join(ctx.paths.userHome, "skills");

  it("stableNodePath maps a Cellar path to the stable link, else keeps it", () => {
    const cellar = "/opt/homebrew/Cellar/node/25.8.1_1/bin/node";
    expect(stableNodePath(cellar, (p) => p === "/opt/homebrew/opt/node/bin/node")).toBe("/opt/homebrew/opt/node/bin/node");
    expect(stableNodePath(cellar, (p) => p === "/opt/homebrew/bin/node")).toBe("/opt/homebrew/bin/node");
    expect(stableNodePath(cellar, () => false)).toBe(cellar);
    expect(stableNodePath("/usr/local/bin/node", () => true)).toBe("/usr/local/bin/node");
    expect(stableNodePath("/usr/local/Cellar/node@22/22.1.0/bin/node", (p) => p === "/usr/local/opt/node@22/bin/node")).toBe("/usr/local/opt/node@22/bin/node");
  });

  it("skills pull never prompts and uses gh when signed in", async () => {
    const r = fakeRunner((cmd) => (cmd === "git" ? bad("remote: Invalid username or token") : undefined));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(join(skillsDir(ctx), ".git"), { recursive: true });
    await runCli(["update", "--no-fetch"], ctx);
    const pull = r.calls.find((c) => c.cmd === "git" && c.args.includes("pull"))!;
    expect(pull.opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(pull.opts.env?.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
    expect(pull.args.slice(0, 4)).toEqual(["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]);
    expect(io.out.join("\n")).toMatch(/skills: git pull failed: .*Invalid username or token\. Fix: run gh auth login/);
  });

  it("a pull failure that is not about credentials gets no gh hint", async () => {
    const r = fakeRunner((cmd) => (cmd === "git" ? bad("fatal: Not possible to fast-forward, aborting.") : undefined));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(join(skillsDir(ctx), ".git"), { recursive: true });
    await runCli(["update", "--no-fetch"], ctx);
    const text = io.out.join("\n");
    expect(text).toContain("skills: git pull failed: fatal: Not possible to fast-forward");
    expect(text).not.toContain("gh auth login");
  });

  it("a missing skills repo is cloned with gh, then linked", async () => {
    const r = fakeRunner();
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    await runCli(["update", "--no-fetch"], ctx);
    expect(r.lines()).toContain(`gh repo clone Oasis-but-better/skills ${skillsDir(ctx)}`);
    const clone = r.calls.find((c) => c.args.includes("clone"))!;
    expect(clone.opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(clone.opts.env?.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
    expect(r.lines().some((l) => l.startsWith("bash ") && l.includes("skills-link.sh"))).toBe(true);
    expect(r.calls.some((c) => c.cmd === "git" && c.args.includes("pull"))).toBe(false);
    expect(io.out.join("\n")).toContain("skills: cloned and linked");
  });

  it("a missing skills repo without gh sign-in fails with the fix, cloning nothing", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "gh" && a[0] === "auth" ? bad("not logged in") : undefined));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    expect(await runCli(["update", "--no-fetch"], ctx)).toBe(1);
    expect(io.out.join("\n")).toContain(`skills: no repo at ${skillsDir(ctx)}. Run: gh auth login, then oasis update`);
    expect(r.calls.some((c) => c.args.includes("clone"))).toBe(false);
  });

  it("a skills folder that is not a git repo is reported and left alone", async () => {
    const r = fakeRunner();
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(skillsDir(ctx), { recursive: true });
    writeFileSync(join(skillsDir(ctx), "keep.txt"), "x");
    await runCli(["update", "--no-fetch"], ctx);
    expect(io.out.join("\n")).toContain(`${skillsDir(ctx)} exists but is not a git repo`);
    expect(existsSync(join(skillsDir(ctx), "keep.txt"))).toBe(true);
    expect(r.calls.some((c) => c.args.includes("clone") || c.args.includes("pull"))).toBe(false);
  });

  it("without gh sign-in, git keeps the user's helper but still never prompts", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "gh" && a[0] === "auth" ? bad("not logged in") : undefined));
    const ctx = makeCtx(root.dir(), r);
    mkdirSync(join(skillsDir(ctx), ".git"), { recursive: true });
    await runCli(["update", "--no-fetch"], ctx);
    const pull = r.calls.find((c) => c.cmd === "git" && c.args.includes("pull"))!;
    expect(pull.args).toEqual(["-C", skillsDir(ctx), "pull", "--ff-only"]);
    expect(pull.opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("a brew link-step failure with the new version in place is a warning", async () => {
    const prefix = join(root.dir(), "brew");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    writeFileSync(join(prefix, "bin", "node"), "");
    const r = fakeRunner((cmd, a) => {
      if (cmd === "brew" && a[0] === "list") return a[2] === "node" ? ok() : bad("", 1);
      if (cmd === "brew" && a[0] === "upgrade") return bad("Error: The brew link step did not complete successfully");
      if (cmd === "brew" && a[0] === "outdated") return ok("");
      if (cmd === "brew" && a[0] === "--prefix") return ok(prefix + "\n");
      return undefined;
    });
    const io = scriptedIo();
    await runCli(["update", "--no-fetch"], makeCtx(root.dir(), r, io));
    const text = io.out.join("\n");
    expect(text).not.toContain("brew upgrade failed");
    expect(text).toContain("warning: node upgraded, but brew could not link all files. Fix: brew link --overwrite node");
  });

  it("a brew upgrade failure that is not link trouble stays a failure", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "brew" && a[0] === "upgrade" ? bad("conflict") : undefined));
    const io = scriptedIo();
    expect(await runCli(["update", "--no-fetch"], makeCtx(root.dir(), r, io))).toBe(1);
    expect(io.out.join("\n")).toContain("brew upgrade failed");
  });

  it("says why before a cask upgrade can ask for sudo", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "brew" && a[0] === "list" ? (a[2] === "tailscale" ? ok() : bad("", 1)) : undefined));
    const io = scriptedIo();
    await runCli(["update", "--no-fetch"], makeCtx(root.dir(), r, io));
    expect(io.out.join("\n")).toContain("brew: upgrading tailscale may ask for your password (sudo)");
  });

  it("update repoints plists with a missing or Cellar-pinned node, and doctor fails on a missing one", async () => {
    const r = fakeRunner((cmd, a, o) => (cmd === "launchctl" && a[0] === "print" && !a[1]!.endsWith("com.oasis.daemon") ? bad("not loaded", 113) : cmd === "launchctl" && a[0] === "print" ? ok() : healthyMac(cmd, a, o)));
    const ctx = makeCtx(root.dir(), r, scriptedIo(), { nodePath: "/opt/homebrew/opt/node/bin/node" });
    mkdirSync(ctx.paths.launchAgents, { recursive: true });
    const gone = join(ctx.paths.launchAgents, "com.oasis.daemon.plist");
    const sched = join(ctx.paths.launchAgents, "dev.oasis.update.plist");
    const host = join(ctx.paths.launchAgents, "dev.oasis.claude.ws.plist");
    const plist = (first: string) => `<plist><dict><key>ProgramArguments</key>\n<array>\n<string>${first}</string>\n<string>x</string></array></dict></plist>`;
    writeFileSync(gone, plist("/opt/homebrew/Cellar/node/25.8.1_1/bin/node"));
    writeFileSync(sched, plist("/opt/homebrew/Cellar/node/25.8.1_1/bin/node"));
    writeFileSync(host, plist("/usr/bin/env"));
    const io = scriptedIo();
    const dctx = { ...ctx, io };
    await runDoctor(dctx);
    expect(io.out.join("\n")).toContain("com.oasis.daemon runs /opt/homebrew/Cellar/node/25.8.1_1/bin/node, which is gone");
    expect(io.out.join("\n")).toContain("Run: oasis update");
    await runCli(["update", "--no-fetch"], ctx);
    const l = r.lines();
    expect(l).toContain("launchctl bootout gui/501/com.oasis.daemon");
    expect(l.some((x) => x.startsWith("launchctl bootstrap gui/501 ") && x.endsWith("com.oasis.daemon.plist"))).toBe(true);
    expect(readFileSync(gone, "utf8")).toContain("<string>/opt/homebrew/opt/node/bin/node</string>");
    expect(readFileSync(gone, "utf8")).toContain("<string>x</string>");
    expect(readFileSync(host, "utf8")).toContain("<string>/usr/bin/env</string>");
    expect(readFileSync(sched, "utf8")).toContain("<string>/opt/homebrew/opt/node/bin/node</string>");
    expect(l.some((x) => x.includes("dev.oasis.update") && /bootout|bootstrap/.test(x))).toBe(false);
  });

  it("a job does not boot itself out; a detached script reloads it after exit", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "launchctl" && a[0] === "print" ? ok() : undefined));
    const spawned: string[][] = [];
    const ctx = makeCtx(root.dir(), r, scriptedIo(), { nodePath: "/opt/homebrew/opt/node/bin/node", spawnDetached: (c, a) => (spawned.push([c, ...a]), 1) });
    ctx.env.XPC_SERVICE_NAME = "dev.oasis.update";
    mkdirSync(ctx.paths.launchAgents, { recursive: true });
    const file = join(ctx.paths.launchAgents, "dev.oasis.update.plist");
    writeFileSync(file, "<plist><dict><key>ProgramArguments</key><array><string>/opt/homebrew/Cellar/node/25.8.1_1/bin/node</string></array></dict></plist>");
    await healPlists(ctx);
    expect(readFileSync(file, "utf8")).toContain("/opt/homebrew/opt/node/bin/node");
    expect(r.lines().some((x) => x.startsWith("launchctl bootout"))).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]![0]).toBe("/bin/sh");
    expect(spawned[0]![2]).toContain(`kill -0 ${process.ppid}`);
    expect(spawned[0]![2]).toMatch(/kill -0 \d+ 2>\/dev\/null \|\| kill -0 \d+.*launchctl bootout 'gui\/501\/dev\.oasis\.update'.*launchctl bootstrap 'gui\/501'/);
  });

  it("doctor warns when a loaded claude host last exited non-zero", async () => {
    const r = fakeRunner((cmd, a, o) => (cmd === "launchctl" && a[0] === "print" ? ok("state = spawn scheduled\n\tlast exit code = 127\n") : healthyMac(cmd, a, o)));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(join(root.dir(), "ws"), { recursive: true });
    seed(ctx, "ws", join(root.dir(), "ws"), { claude: true });
    await runDoctor(ctx);
    expect(io.out.join("\n")).toMatch(/\[warn\] host ws\s+claude host loaded, but its last exit code was 127/);
  });

  it("doctor warns on a Cellar-pinned plist whose node still exists", async () => {
    const node = join(root.dir(), "Cellar", "node", "25.8.1_1", "bin", "node");
    mkdirSync(join(node, ".."), { recursive: true });
    writeFileSync(node, "");
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(healthyMac), io);
    mkdirSync(ctx.paths.launchAgents, { recursive: true });
    writeFileSync(join(ctx.paths.launchAgents, "com.oasis.daemon.plist"), `<plist><dict><key>ProgramArguments</key><array><string>${node}</string></array></dict></plist>`);
    await runDoctor(ctx);
    expect(io.out.join("\n")).toMatch(/\[warn\] job node\s+com\.oasis\.daemon is pinned to a Homebrew Cellar path/);
  });
});

describe("oasis setup", () => {
  it("writes config and policy, turns on autostart and the hosts", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "agy" && args[0] === "remote-control" ? ok("not running") : healthyMac(cmd, args, {})));
    const io = scriptedIo({ asks: ["server"] });
    const ctx = makeCtx(root.dir(), r, io);
    mkdirSync(join(ctx.paths.userHome, "skills"), { recursive: true });
    const ws = join(root.dir(), "ws");
    mkdirSync(ws);
    seed(ctx, "ws", ws, { claude: true, agy: true });

    expect(await runSetup(ctx)).toBe(true);
    expect(readFileSync(ctx.paths.plist, "utf8")).toContain("<string>--foreground</string>");
    expect(r.lines()).toContain(`launchctl bootstrap gui/501 ${ctx.paths.plist}`);
    expect(readConfig(ctx.paths)).toMatchObject({ hosts: { claude: true, agy: true } });
    expect(existsSync(ctx.paths.powerFile)).toBe(true);
    expect(existsSync(join(ctx.paths.launchAgents, `${label("ws")}.plist`))).toBe(true);
    expect(r.lines()).toContain("agy remote-control start --name mac-mini");
    expect(r.calls.some((c) => c.cmd === "bash")).toBe(true);
    expect(io.out.join("\n")).toContain("sudo oasis power install");
    // safe to rerun
    expect(await runSetup(ctx)).toBe(true);
  });

  it("never signs in to claude or agy: prints the login command, still saves the host default", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "claude" && args[0] === "auth" ? bad("signed out") : healthyMac(cmd, args, {})));
    const io = scriptedIo({ asks: ["skip"], confirms: [false, true, true] });
    const ctx = makeCtx(root.dir(), r, io);
    await runSetup(ctx);
    expect(io.out.join("\n")).toContain("Sign in yourself: claude auth login");
    expect(r.calls.some((c) => c.cmd === "claude" && c.args[0] === "auth" && c.opts.inherit)).toBe(false);
    expect(readConfig(ctx.paths).hosts.claude).toBe(true);
    expect(r.lines().some((l) => l.includes(".claude."))).toBe(false);
  });

  it("stops when node or git is missing", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner((cmd, a) => (cmd === "git" ? absent : healthyMac(cmd, a, {}))), io);
    expect(await runSetup(ctx)).toBe(false);
    expect(io.out.join("\n")).toContain("Setup stopped: fix git");
  });

  it("runs an accepted fix with the terminal for sign-in flows", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "gh" && args[0] === "auth" ? bad("not logged in") : healthyMac(cmd, args, {})));
    const ctx = makeCtx(root.dir(), r, scriptedIo({ asks: ["skip"], confirms: [true, false, false, false, false] }));
    await runSetup(ctx);
    const login = r.calls.find((c) => c.cmd === "gh" && c.args.join(" ") === "auth login");
    expect(login?.opts.inherit).toBe(true);
  });
});

describe("oasis doctor", () => {
  it("passes on a healthy Mac and exits 1 on a problem", async () => {
    const good = (): ReturnType<typeof fakeRunner> => fakeRunner((cmd, args) => (cmd === "bash" ? ok("CHECK PASS: no drift") : healthyMac(cmd, args, {})));
    const io = scriptedIo();
    expect(await runDoctor(makeCtx(root.dir(), good(), io))).toBe(0);
    expect(io.out.at(-1)).toBe("all good");

    const io2 = scriptedIo();
    const drift = fakeRunner((cmd, args) => (cmd === "bash" ? { code: 1, stdout: "DRIFT /x: missing\nCHECK FAIL: 1 drift item(s)", stderr: "" } : healthyMac(cmd, args, {})));
    expect(await runDoctor(makeCtx(root.dir(), drift, io2))).toBe(1);
    expect(io2.out.join("\n")).toContain("DRIFT /x: missing");
    expect(io2.out.at(-1)).toBe("1 problem");
  });

  it("flags a claude host that exited with Workspace not trusted, and a low disk", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "df" ? ok("h\n/dev/x 1 1 1048576 1% /\n") : cmd === "defaults" ? bad("no key") : cmd === "bash" ? ok() : healthyMac(cmd, args, {})));
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    writeConfig(ctx.paths, { ...defaultConfig(), hosts: { claude: true, agy: false } });
    seed(ctx, "w", "/w", { claude: true });
    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-w.log"), "Error: Workspace not trusted\n");
    expect(await runDoctor(ctx)).toBe(1);
    const text = io.out.join("\n");
    expect(text).toContain("claude exited: Workspace not trusted");
    expect(text).toContain("1.0 GB free");
    expect(text).toContain("Auto-login");
  });
});

describe("oasis env", () => {
  const SECRET = "cli-secret-VALUE-91";
  /** A temp git repo that ignores .env, in a workspace of the temp store. */
  function envRepo(ctx: CliContext, files: Record<string, string> = { ".env.example": "API_KEY=\nREGION=eu\nDB=\n" }): string {
    const repo = join(root.dir(), "user", "Workspaces", "pebble", "api");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "/.env\n");
    for (const [f, t] of Object.entries(files)) writeFileSync(join(repo, f), t);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    seed(ctx, "pebble", dirname(repo), {}, [repo]);
    return repo;
  }

  it("lists what is set and what is missing, per repo and per key", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    writeFileSync(join(repo, ".env"), "API_KEY=abc\nDB=\n");
    expect(await runCli(["env"], ctx)).toBe(0);
    expect(io.out).toEqual(["pebble  me/api  .env  1 of 3 set  missing: REGION, DB"]);
    io.out.length = 0;
    expect(await runCli(["env", "pebble", "api"], ctx)).toBe(0);
    expect(io.out).toEqual(["pebble  me/api  .env  1 of 3 set  missing: REGION, DB", "  API_KEY  set", "  REGION  template only", "  DB  missing"]);
    expect(io.out.join("\n")).not.toContain("abc");
  });

  it("says when a repo has no env file and refuses unknown names", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    envRepo(ctx, {});
    await runCli(["env"], ctx);
    expect(io.out).toEqual(["pebble  me/api  no env file"]);
    expect(await runCli(["env", "nope"], ctx)).toBe(1);
    expect(await runCli(["env", "pebble", "nope"], ctx)).toBe(1);
  });

  it("set takes the value from the secret prompt, writes it, and never prints it", async () => {
    const io = scriptedIo({ secrets: [SECRET] });
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    expect(await runCli(["env", "set", "pebble", "api", "API_KEY"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".env"), "utf8")).toContain(`API_KEY=${SECRET}`);
    expect(statSync(join(repo, ".env")).mode & 0o777).toBe(0o600);
    expect(io.out).toEqual(["set API_KEY in pebble/me/api .env"]);
    expect(io.out.join("\n")).not.toContain(SECRET);
    // Nothing reached the store either.
    const dbs = readdirSync(ctx.paths.data).filter((f) => statSync(join(ctx.paths.data, f)).isFile());
    expect(dbs.map((f) => readFileSync(join(ctx.paths.data, f)).toString("latin1")).join("")).not.toContain(SECRET);
  });

  it("refuses KEY=value and extra words on the command line without echoing them", async () => {
    const io = scriptedIo({ secrets: [SECRET] });
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    expect(await runCli(["env", "set", "pebble", "api", `API_KEY=${SECRET}`], ctx)).toBe(1);
    expect(await runCli(["env", "set", "pebble", "api", "API_KEY", SECRET], ctx)).toBe(1);
    expect(io.out.join("\n")).toContain("usage: oasis env");
    expect(io.out.join("\n")).not.toContain(SECRET);
    expect(existsSync(join(repo, ".env"))).toBe(false);
  });

  it("needs --file when a repo has several env files, and --exclude when git does not ignore the file", async () => {
    const io = scriptedIo({ secrets: ["v", "v"] });
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx, { ".env.example": "A=\n" });
    mkdirSync(join(repo, "svc"));
    writeFileSync(join(repo, "svc", ".env.example"), "B=\n");
    expect(await runCli(["env", "set", "pebble", "api", "B"], ctx)).toBe(1);
    expect(io.out.join("\n")).toContain("pass --file: .env, svc/.env");
    expect(await runCli(["env", "set", "pebble", "api", "B", "--file", "svc/.env"], ctx)).toBe(1);
    expect(io.out.join("\n")).toContain("env_not_ignored: svc/.env");
    expect(existsSync(join(repo, "svc", ".env"))).toBe(false);
    expect(await runCli(["env", "set", "pebble", "api", "B", "--file", "svc/.env", "--exclude"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/svc/.env");
  });
});

describe("oasis env unset and template", () => {
  const SECRET = "cli-secret-VALUE-92";
  function envRepo(ctx: CliContext): string {
    const repo = join(root.dir(), "user", "Workspaces", "pebble", "api");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "/.env\n");
    writeFileSync(join(repo, ".env.example"), "# keys\nAPI_KEY=\nREGION=eu\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    seed(ctx, "pebble", dirname(repo), {}, [repo]);
    return repo;
  }

  it("set --template adds the key name to the template, never the value", async () => {
    const io = scriptedIo({ secrets: [SECRET] });
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    expect(await runCli(["env", "set", "pebble", "api", "NEWKEY", "--template"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".env"), "utf8")).toContain(`NEWKEY=${SECRET}`);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("# keys\nAPI_KEY=\nREGION=eu\nNEWKEY=\n");
    expect(io.out.join("\n")).not.toContain(SECRET);
  });

  it("unset removes a key; --template removes it from the template too", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    writeFileSync(join(repo, ".env"), `API_KEY=${SECRET}\nREGION=us\n`);
    expect(await runCli(["env", "unset", "pebble", "api", "REGION"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe(`API_KEY=${SECRET}\n`);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toContain("REGION=eu");
    expect(await runCli(["env", "unset", "pebble", "api", "API_KEY", "--template"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("# keys\nREGION=eu\n");
    expect(await runCli(["env", "unset", "pebble", "api", "A=1"], ctx)).toBe(1);
    expect(io.out.join("\n")).not.toContain(SECRET);
  });

  it("unset of a key that is not in .env, or with no .env, prints a line, exits 1 and creates no .env", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    expect(await runCli(["env", "unset", "pebble", "api", "REGION"], ctx)).toBe(1);
    expect(io.out).toEqual(["REGION is not in .env"]);
    expect(existsSync(join(repo, ".env"))).toBe(false);
    writeFileSync(join(repo, ".env"), "API_KEY=x\n");
    io.out.length = 0;
    expect(await runCli(["env", "unset", "pebble", "api", "REGION"], ctx)).toBe(1);
    expect(io.out).toEqual(["REGION is not in .env"]);
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("API_KEY=x\n");
  });

  it("template --remove with no template prints a line and exits 1", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    rmSync(join(repo, ".env.example"));
    writeFileSync(join(repo, ".env"), "A=1\n");
    expect(await runCli(["env", "template", "pebble", "api", "--remove", "A"], ctx)).toBe(1);
    expect(io.out).toEqual(["no template next to .env"]);
    expect(existsSync(join(repo, ".env.example"))).toBe(false);
  });

  it("template adds every only-in-.env key without a value, and --remove removes keys", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    const repo = envRepo(ctx);
    writeFileSync(join(repo, ".env"), `API_KEY=x\nA_ONLY=${SECRET}\nB_ONLY=1\n`);
    expect(await runCli(["env", "template", "pebble", "api"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("# keys\nAPI_KEY=\nREGION=eu\nA_ONLY=\nB_ONLY=\n");
    expect(io.out.join("\n")).not.toContain(SECRET);
    io.out.length = 0;
    expect(await runCli(["env", "template", "pebble", "api"], ctx)).toBe(0);
    expect(io.out[0]).toContain("nothing to add");
    expect(await runCli(["env", "template", "pebble", "api", "--remove", "A_ONLY", "--remove", "B_ONLY"], ctx)).toBe(0);
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("# keys\nAPI_KEY=\nREGION=eu\n");
  });
});

describe("oasis main", () => {
  it("prints help and rejects unknown commands", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), fakeRunner(), io);
    expect(await runCli([], ctx)).toBe(0);
    expect(await runCli(["--version"], ctx)).toBe(0);
    expect(await runCli(["start"], ctx)).toBe(1);
    expect(io.out.join("\n")).toContain("oasis doctor");
  });
});

describe("per-command help", () => {
  it.each(Object.keys(COMMAND_HELP))("`oasis %s --help` prints its own usage and an example", async (cmd) => {
    const io = scriptedIo();
    expect(await runCli([cmd, "--help"], makeCtx(root.dir(), fakeRunner(), io))).toBe(0);
    const text = io.out.join("\n");
    expect(text).toContain(`usage: oasis ${cmd}`);
    expect(text).toContain("example: oasis ");
    expect(text).not.toContain("one-time Mac setup");
  });
  it("`oasis help power`, no topic and an unknown topic", async () => {
    const a = scriptedIo();
    await runCli(["help", "power"], makeCtx(root.dir(), fakeRunner(), a));
    expect(a.out.join("\n")).toBe(COMMAND_HELP.power);
    const b = scriptedIo();
    await runCli(["--help"], makeCtx(root.dir(), fakeRunner(), b));
    expect(b.out.join("\n")).toContain("one-time Mac setup");
  });
});
