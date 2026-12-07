// Host mechanics: placement, status from one launchctl list, log links, agy status. Fake runner, temp HOME.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Workspace } from "../contract/index.ts";
import { claudeHostUrl, claudePlacement, createHostsControl } from "./hosts.ts";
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
  it("one launchctl list and one agy status for all workspaces; links and errors from logs", async () => {
    const r = fakeRunner((cmd, args) => {
      if (cmd === "launchctl" && args[0] === "list") return ok(`PID\tStatus\tLabel\n123\t0\t${label("up")}\n-\t1\t${label("down")}\n456\t0\tother.job\n`);
      if (cmd === "agy") return ok("Daemon status: running\nInstance name: MacBook-Pro-1 (find it at https://antigravity.google.com)\n");
      return undefined;
    });
    const ctx = makeCtx(root.dir(), r);
    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-up.log"), "\x1b[2mlink\x1b[0m https://claude.ai/code?environment=env_abc\n");
    writeFileSync(join(ctx.paths.logs, "claude-down.log"), "Error: Workspace not trusted\n");
    const st = await createHostsControl(ctx).status([
      ws("up", { hosts: { claude: true, agy: true } }),
      ws("down", { hosts: { claude: true } }),
      ws("gone", { hosts: { claude: true } }),
      ws("off"),
    ]);
    expect(st.up).toEqual({ claude: { on: true, running: true, url: "https://claude.ai/code?environment=env_abc" }, agy: { on: true, running: true, instance: "MacBook-Pro-1" } });
    expect(st.down!.claude).toEqual({ on: true, running: false, error: "Workspace not trusted" });
    expect(st.gone!.claude).toEqual({ on: true, running: false, error: "Host not loaded" });
    expect(st.off).toEqual({ claude: { on: false, running: false }, agy: { on: false, running: false } });
    expect(r.lines().filter((l) => l.startsWith("launchctl"))).toEqual(["launchctl list"]);
    expect(r.lines().filter((l) => l.startsWith("agy"))).toEqual(["agy remote-control status"]);
  });

  it("returns no link while the host is not running", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "list" ? ok(`PID\tStatus\tLabel\n-\t1\t${label("stale")}\n`) : undefined));
    const ctx = makeCtx(root.dir(), r);
    mkdirSync(ctx.paths.logs, { recursive: true });
    writeFileSync(join(ctx.paths.logs, "claude-stale.log"), "https://claude.ai/code?environment=env_old\n");
    const st = await createHostsControl(ctx).status([ws("stale", { hosts: { claude: true } })]);
    expect(st.stale!.claude.url).toBeUndefined();
  });

  it("makes no calls when no host is on", async () => {
    const r = fakeRunner();
    await createHostsControl(makeCtx(root.dir(), r)).status([ws("a")]);
    expect(r.calls).toEqual([]);
  });
});

describe("hosts apply and remove", () => {
  it("claude on installs the job in the repo folder; off removes it", async () => {
    const r = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "print" ? bad("not loaded", 113) : undefined));
    const ctx = makeCtx(root.dir(), r);
    const c = createHostsControl(ctx);
    const w = ws("w", { repos: [repo("/w/w/a")], hosts: { claude: true } });
    await c.apply(w, { claude: true }, []);
    expect(r.lines().some((l) => l.startsWith("launchctl bootstrap"))).toBe(true);
    await c.apply({ ...w, hosts: { claude: false } }, { claude: false }, []);
    expect(r.lines().some((l) => l.startsWith("launchctl bootout"))).toBe(true);
  });

  it("agy off stops the daemon only when no other workspace wants it; a failed start throws", async () => {
    const r = fakeRunner();
    const c = createHostsControl(makeCtx(root.dir(), r));
    await c.apply(ws("a"), { agy: false }, [ws("b", { hosts: { agy: true } })]);
    expect(r.lines()).toEqual([]);
    await c.apply(ws("a"), { agy: false }, [ws("b", { hosts: { agy: true }, archived: true })]);
    expect(r.lines()).toEqual(["agy remote-control stop"]);
    const down = fakeRunner((cmd, args) => (cmd === "agy" ? (args[1] === "status" ? ok("Daemon status: not running") : bad("boom")) : undefined));
    await expect(createHostsControl(makeCtx(root.dir(), down)).apply(ws("a"), { agy: true }, [])).rejects.toThrow("agy host start failed: boom");
  });

  it("a failed agy step undoes the Claude step; a bootstrap failure leaves no plist", async () => {
    const r = fakeRunner((cmd, args) => {
      if (cmd === "launchctl" && args[0] === "print") return bad("not loaded", 113);
      if (cmd === "agy") return { code: 127, stdout: "", stderr: "not found", notFound: true };
      return undefined;
    });
    const ctx = makeCtx(root.dir(), r);
    const w = ws("w", { hosts: { claude: true, agy: true } });
    await expect(createHostsControl(ctx).apply(w, { claude: true, agy: true }, [])).rejects.toThrow("agy is not installed");
    expect(r.lines().some((l) => l.startsWith("launchctl bootout"))).toBe(true);
    expect(existsSync(join(ctx.paths.launchAgents, `${label("w")}.plist`))).toBe(false);

    const boot = fakeRunner((cmd, args) => (cmd === "launchctl" && args[0] === "print" ? bad("not loaded", 113) : cmd === "launchctl" && args[0] === "bootstrap" ? bad("nope", 5) : undefined));
    const ctx2 = makeCtx(root.dir(), boot);
    await expect(createHostsControl(ctx2).apply(w, { claude: true }, [])).rejects.toThrow("launchctl bootstrap");
    expect(existsSync(join(ctx2.paths.launchAgents, `${label("w")}.plist`))).toBe(false);
  });

  it("rollback restores a Claude host that was on before", async () => {
    const r = fakeRunner((cmd, args) => {
      if (cmd === "launchctl" && args[0] === "print") return bad("not loaded", 113);
      if (cmd === "agy") return { code: 127, stdout: "", stderr: "not found", notFound: true };
      return undefined;
    });
    const w = ws("w", { hosts: { claude: false, agy: true } });
    await expect(createHostsControl(makeCtx(root.dir(), r)).apply(w, { claude: false, agy: true }, [], { claude: true })).rejects.toThrow();
    expect(r.lines().filter((l) => l.startsWith("launchctl bootstrap"))).toHaveLength(1);
  });

  it("applies run one at a time", async () => {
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
    await Promise.all([c.apply(ws("a"), { agy: false }, []), c.apply(ws("b"), { agy: false }, [])]);
    expect(peak).toBe(1);
  });
});
