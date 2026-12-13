// Host mechanics: placement, machine-level serving, status from one launchctl list, log links, agy status, open_session.
// Fake runner, temp HOME.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Workspace } from "../contract/index.ts";
import { claudeHostUrl, claudePlacement, createHostsControl, enableClaudeHost, ensureAgyRunning, trustSkillsForHosts } from "./hosts.ts";
import type { Config } from "./config.ts";
import { allowClaudeAdditionalDir } from "./trust.ts";
import type { Runner } from "./runner.ts";
import { bad, fakeRunner, makeCtx, ok, tmpRoot } from "./testkit.ts";
import { claudeLabel, hostLabelPrefix, resolvePaths } from "./paths.ts";

const root = tmpRoot();
/** The Claude host label in this test's temp home. */
const label = (workspace: string) => claudeLabel(makeCtx(root.dir(), fakeRunner()).paths, workspace);
const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({ id, name: id, folder: `/w/${id}`, repos: [], archived: false, ...over });
const repo = (path: string) => ({ id: "me/x", workspace: "w", path, check: null, default_branch: "main" });

describe("claude host placement", () => {
  it("one repo: its folder in worktree mode; otherwise the workspace folder, same-dir", () => {
    expect(claudePlacement({ name: "w", path: "/w", repos: ["/w/a"] })).toEqual({ dir: "/w/a", spawn: "worktree" });
    expect(claudePlacement({ name: "w", path: "/w", repos: ["/w/a", "/w/b"] })).toEqual({ dir: "/w", spawn: "same-dir" });
    expect(claudePlacement({ name: "w", path: "/w", repos: [] })).toEqual({ dir: "/w", spawn: "same-dir" });
  });
});

describe("claudeHostUrl", () => {
  it("finds the last link through ANSI colors and hyperlinks", () => {
    const log = [
      "\x1b[32mReady\x1b[0m https://claude.ai/code?environment=env_old",
      "\x1b[1m\x1b]8;;https://claude.ai/code?environment=env_NEW-1\x07https://claude.ai/code?environment=env_NEW-1\x1b]8;;\x07\x1b[0m",
    ].join("\n");
    expect(claudeHostUrl(log)).toBe("https://claude.ai/code?environment=env_NEW-1");
    expect(claudeHostUrl("nothing here")).toBeUndefined();
  });
});

describe("host labels", () => {
  it("keep dev.oasis under ~/.oasis and add a stable hash of any other root", () => {
    expect(hostLabelPrefix("/Users/me/.oasis", "/Users/me")).toBe("dev.oasis");
    const other = hostLabelPrefix("/tmp/x/oasis", "/Users/me");
    expect(other).toMatch(/^dev\.oasis\.[0-9a-f]{8}$/);
    expect(hostLabelPrefix("/tmp/x/oasis", "/Users/me")).toBe(other);
    expect(hostLabelPrefix("/tmp/y/oasis", "/Users/me")).not.toBe(other);
    const ctx = makeCtx(root.dir(), fakeRunner());
    expect(claudeLabel(ctx.paths, "w")).toBe(`${ctx.paths.hostLabels}.claude.w`);
    expect(ctx.paths.hostLabels).not.toBe("dev.oasis");
    expect(resolvePaths({}).hostLabels).toBe("dev.oasis");
    expect(claudeLabel(resolvePaths({}), "pebble")).toBe("dev.oasis.claude.pebble");
  });
});

describe("hosts status", () => {
  it("one launchctl list and one agy status for all workspaces; links, errors, and machine summary", async () => {
    const r = fakeRunner((cmd, args) => {
      if (cmd === "launchctl" && args[0] === "list") return ok(`PID\tStatus\tLabel\n123\t0\t${label("up")}\n-\t1\t${label("down")}\n456\t0\tother.job\n`);
      if (cmd === "agy") return ok("Daemon status: running\nInstance name: MacBook-Pro-1 (find it at https://antigravity.google.com)\n");
      return undefined;
    });
    const ctx = makeCtx(root.dir(), r);
    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-up.log"), "\x1b[2mlink\x1b[0m https://claude.ai/code?environment=env_abc\n");
    writeFileSync(join(ctx.paths.logs, "claude-down.log"), "Error: Workspace not trusted\n");
    const st = await createHostsControl(ctx).status(
      [ws("up"), ws("down"), ws("gone"), ws("arch", { archived: true })],
      { claude: true, agy: true },
    );
    expect(st.workspaces.up).toEqual({ claude: { on: true, running: true, url: "https://claude.ai/code?environment=env_abc" }, agy: { on: true, running: true, instance: "MacBook-Pro-1" } });
    expect(st.workspaces.down!.claude).toEqual({ on: true, running: false, error: "Workspace not trusted" });
    expect(st.workspaces.gone!.claude).toEqual({ on: true, running: false, error: "Host not loaded" });
    expect(st.workspaces.arch).toEqual({ claude: { on: false, running: false }, agy: { on: false, running: false } });
    expect(st.machine).toEqual({ claude: { on: true, running: 1, total: 3 }, agy: { on: true, running: true, instance: "MacBook-Pro-1" } });
    expect(r.lines().filter((l) => l.startsWith("launchctl"))).toEqual(["launchctl list"]);
    expect(r.lines().filter((l) => l.startsWith("agy"))).toEqual(["agy remote-control status"]);
  });

  it("returns no link while the host is not running", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "list" ? ok(`PID\tStatus\tLabel\n-\t1\t${label("stale")}\n`) : undefined));
    const ctx = makeCtx(root.dir(), r);
    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-stale.log"), "https://claude.ai/code?environment=env_old\n");
    const st = await createHostsControl(ctx).status([ws("stale")], { claude: true, agy: false });
    expect(st.workspaces.stale!.claude.url).toBeUndefined();
  });

  it("makes no calls when both serving flags are off", async () => {
    const r = fakeRunner();
    const st = await createHostsControl(makeCtx(root.dir(), r)).status([ws("a")], { claude: false, agy: false });
    expect(r.calls).toEqual([]);
    expect(st.machine).toEqual({ claude: { on: false, running: 0, total: 1 }, agy: { on: false, running: false } });
  });
});

describe("machine-level setServing, syncWorkspace, removeWorkspace", () => {
  it("serve_claude ON provisions all active workspaces and skips archived; OFF removes all", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "print" ? bad("not loaded", 113) : undefined));
    const ctx = makeCtx(root.dir(), r);
    const c = createHostsControl(ctx);
    const list = [ws("a", { repos: [repo("/w/a/r")] }), ws("b"), ws("arch", { archived: true })];
    await c.setServing("claude", true, list);
    expect(existsSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, "a")}.plist`))).toBe(true);
    expect(existsSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, "b")}.plist`))).toBe(true);
    expect(existsSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, "arch")}.plist`))).toBe(false);
    expect(r.lines().filter((l) => l.startsWith("launchctl bootstrap"))).toHaveLength(2);

    await c.setServing("claude", false, list);
    expect(r.lines().filter((l) => l.startsWith("launchctl bootout"))).toHaveLength(3);
    expect(existsSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, "a")}.plist`))).toBe(false);
    expect(existsSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, "b")}.plist`))).toBe(false);
  });

  it("serve_agy ON trusts every active workspace folder and starts agy; OFF stops agy", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "agy" && args[1] === "status" ? ok("Daemon status: stopped") : undefined));
    const ctx = makeCtx(root.dir(), r);
    const c = createHostsControl(ctx);
    const list = [ws("a"), ws("b"), ws("arch", { archived: true })];
    await c.setServing("agy", true, list);
    const agySettings = JSON.parse(readFileSync(ctx.paths.agySettings, "utf8")) as { trustedWorkspaces?: string[] };
    expect(agySettings.trustedWorkspaces).toContain("/w/a");
    expect(agySettings.trustedWorkspaces).toContain("/w/b");
    expect(agySettings.trustedWorkspaces).not.toContain("/w/arch");
    expect(r.lines().some((l) => l.startsWith("agy remote-control start --name"))).toBe(true);

    await c.setServing("agy", false, list);
    expect(r.lines()).toContain("agy remote-control stop");
  });

  it("setServing throws when agy start fails or launchctl bootstrap fails", async () => {
    const down = fakeRunner((cmd, args) => (cmd === "agy" ? (args[1] === "status" ? ok("Daemon status: not running") : bad("boom")) : undefined));
    await expect(createHostsControl(makeCtx(root.dir(), down)).setServing("agy", true, [ws("a")])).rejects.toThrow("agy host start failed: boom");

    const boot = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "print" ? bad("not loaded", 113) : cmd === "launchctl" && args[0] === "bootstrap" ? bad("nope", 5) : undefined));
    const ctx2 = makeCtx(root.dir(), boot);
    await expect(createHostsControl(ctx2).setServing("claude", true, [ws("w")])).rejects.toThrow("launchctl bootstrap");
    expect(existsSync(join(ctx2.paths.launchAgents, `${claudeLabel(ctx2.paths, "w")}.plist`))).toBe(false);
  });

  it("host changes run one at a time", async () => {
    let active = 0;
    let peak = 0;
    const r: Runner = {
      async run(cmd, args) {
        if (cmd === "agy" && args[1] === "stop") {
          active++;
          peak = Math.max(peak, active);
          await new Promise((res) => setTimeout(res, 10));
          active--;
        }
        return ok();
      },
    };
    const c = createHostsControl(makeCtx(root.dir(), r));
    await Promise.all([c.setServing("agy", false, []), c.setServing("agy", false, [])]);
    expect(peak).toBe(1);
  });
});

describe("openSession", () => {
  it("claude: errors with claude_not_served when serve_claude is off", async () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    await expect(createHostsControl(ctx).openSession(ws("a"), "claude", { claude: false, agy: false })).rejects.toThrow("claude_not_served");
  });

  it("claude: returns URL immediately when host is already warm", async () => {
    const lbl = claudeLabel(makeCtx(root.dir(), fakeRunner()).paths, "a");
    const r = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "list" ? ok(`PID\tStatus\tLabel\n42\t0\t${lbl}\n`) : undefined));
    const ctx = makeCtx(root.dir(), r);
    const c = createHostsControl(ctx);
    mkdirSync(ctx.paths.launchAgents, { recursive: true });
    writeFileSync(join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, "a")}.plist`), "<plist/>");
    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-a.log"), "https://claude.ai/code?environment=env_warm\n");
    const res = await c.openSession(ws("a"), "claude", { claude: true, agy: false }, { timeoutMs: 200, pollMs: 10 });
    expect(res).toEqual({ url: "https://claude.ai/code?environment=env_warm", harness: "claude", folder: "/w/a" });
  });

  it("claude: installs if missing and warms within timeout", async () => {
    let calls = 0;
    const ctx = makeCtx(root.dir(), {
      async run(cmd, args) {
        if (cmd === "launchctl" && args[0] === "print") return bad("not loaded", 113);
        if (cmd === "launchctl" && args[0] === "list") {
          calls++;
          if (calls >= 3) {
            mkdirSync(ctx.paths.logs, { recursive: true });
            writeFileSync(join(ctx.paths.logs, "claude-a.log"), "https://claude.ai/code?environment=env_polled\n");
            return ok(`PID\tStatus\tLabel\n99\t0\t${claudeLabel(ctx.paths, "a")}\n`);
          }
          return ok("PID\tStatus\tLabel\n");
        }
        return ok();
      },
    });
    const res = await createHostsControl(ctx).openSession(ws("a"), "claude", { claude: true, agy: false }, { timeoutMs: 500, pollMs: 10 });
    expect(res).toEqual({ url: "https://claude.ai/code?environment=env_polled", harness: "claude", folder: "/w/a" });
  });

  it("claude: reports timeout error with log path, and Workspace not trusted", async () => {
    const ctx = makeCtx(root.dir(), fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "print" ? bad("not loaded", 113) : undefined)));
    await expect(createHostsControl(ctx).openSession(ws("a"), "claude", { claude: true, agy: false }, { timeoutMs: 30, pollMs: 10 }))
      .rejects.toThrow("Timed out waiting for Claude host URL");

    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-a.log"), "Error: Workspace not trusted\n");
    await expect(createHostsControl(ctx).openSession(ws("a"), "claude", { claude: true, agy: false }, { timeoutMs: 30, pollMs: 10 }))
      .rejects.toThrow("Workspace not trusted");
  });

  it("agy: errors when off, else trusts folder, ensures running, and returns instance + folder note", async () => {
    const ctxOff = makeCtx(root.dir(), fakeRunner());
    await expect(createHostsControl(ctxOff).openSession(ws("a"), "agy", { claude: false, agy: false })).rejects.toThrow("agy_not_served");

    const r = fakeRunner((cmd, args) => (cmd === "agy" && args[1] === "status" ? ok("Daemon status: running\nInstance name: Studio-Mac\n") : undefined));
    const ctx = makeCtx(root.dir(), r);
    const res = await createHostsControl(ctx).openSession(ws("a"), "agy", { claude: false, agy: true });
    expect(res).toEqual({
      url: "https://antigravity.google.com",
      harness: "agy",
      instance: "Studio-Mac",
      folder: "/w/a",
      note: "Pick instance Studio-Mac, folder /w/a",
    });
    const agySettings = JSON.parse(readFileSync(ctx.paths.agySettings, "utf8")) as { trustedWorkspaces?: string[] };
    expect(agySettings.trustedWorkspaces).toContain("/w/a");
  });
});

describe("skills folder trust and additional directory permissions", () => {
  it("allowClaudeAdditionalDir writes additionalDirectories and Read/Edit/Write/Bash rules idempotently with backup", () => {
    const dir = root.dir();
    const settingsFile = join(dir, ".claude", "settings.json");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ model: "opus", permissions: { allow: ["Bash(git status)"] } }));

    const skillsDir = join(dir, "skills");
    expect(allowClaudeAdditionalDir(settingsFile, skillsDir)).toBe(true);
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as {
      model?: string;
      permissions?: { additionalDirectories?: string[]; allow?: string[] };
    };
    expect(parsed.model).toBe("opus");
    expect(parsed.permissions?.additionalDirectories).toEqual([skillsDir]);
    expect(parsed.permissions?.allow).toEqual([
      "Bash(git status)",
      `Read(${skillsDir}/**)`,
      `Edit(${skillsDir}/**)`,
      `Write(${skillsDir}/**)`,
      "Bash(oasis skills*)",
    ]);
    expect(existsSync(`${settingsFile}.oasis-backup`)).toBe(true);
    expect(allowClaudeAdditionalDir(settingsFile, skillsDir)).toBe(false);
  });

  it("enableClaudeHost and ensureAgyRunning trust and allow ~/skills when it exists", async () => {
    const ctx = makeCtx(root.dir(), fakeRunner((cmd, args) => {
      if (cmd === "agy" && args[1] === "status") return ok("Daemon status: running\n");
      return ok();
    }));
    mkdirSync(ctx.paths.skillsRepo, { recursive: true });

    const cfg: Config = { version: 1, hosts: { claude: false, agy: false } };
    expect(await enableClaudeHost(ctx, { name: "app", path: "/w/app" }, cfg)).toMatchObject({ ok: true });
    expect(await ensureAgyRunning(ctx)).toMatchObject({ ok: true });
    expect(trustSkillsForHosts(ctx, cfg)).toEqual([]);

    const claudeJson = JSON.parse(readFileSync(ctx.paths.claudeJson, "utf8")) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    expect(claudeJson.projects?.[ctx.paths.skillsRepo]?.hasTrustDialogAccepted).toBe(true);
    const claudeSettings = JSON.parse(readFileSync(ctx.paths.claudeSettings, "utf8")) as { permissions?: { additionalDirectories?: string[] } };
    expect(claudeSettings.permissions?.additionalDirectories).toContain(ctx.paths.skillsRepo);
    const agySettings = JSON.parse(readFileSync(ctx.paths.agySettings, "utf8")) as { trustedWorkspaces?: string[] };
    expect(agySettings.trustedWorkspaces).toContain(ctx.paths.skillsRepo);
  });
});
