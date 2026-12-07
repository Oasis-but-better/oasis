// Jobs that run a main.js other than the installed build's (an old source-clone build): doctor reports, heal and `update --finish` repoint.

import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.ts";
import type { CliContext } from "./context.ts";
import { runDoctor } from "./doctor.ts";
import { healPlists, stalePlists } from "./launchd.ts";
import { resolvePaths } from "./paths.ts";
import { cliEntry } from "./slots.ts";
import { fakeRunner, healthyMac, makeCtx, ok, scriptedIo, tmpRoot } from "./testkit.ts";
import { runUpdate } from "./updateCmd.ts";

const root = tmpRoot();
const SOURCE = "/Users/x/.oasis/source/daemon/dist/cli/main.js";
const NODE = "/usr/local/bin/node";
/** A job plist as `jobEnv` writes it: with the root's OASIS_HOME, or none for the default root. */
const plist = (entry: string, home?: string, node = NODE) =>
  `<plist><dict><key>ProgramArguments</key>\n<array>\n<string>${node}</string>\n<string>${entry}</string>\n<string>start</string></array>${home ? `<key>EnvironmentVariables</key><dict><key>OASIS_HOME</key><string>${home}</string></dict>` : ""}</dict></plist>`;

/** A ctx with a live slot, so cliEntry is under app/current. */
function slotted(over: Partial<CliContext> = {}, runner = fakeRunner((c, a, o) => (c === "launchctl" && a[0] === "print" ? ok() : healthyMac(c, a, o)))) {
  const ctx = makeCtx(root.dir(), runner, scriptedIo(), over);
  mkdirSync(join(ctx.paths.app.slots, "a", "daemon", "dist", "cli"), { recursive: true });
  writeFileSync(join(ctx.paths.app.slots, "a", "daemon", "dist", "cli", "main.js"), "");
  symlinkSync(join(ctx.paths.app.slots, "a"), ctx.paths.app.current);
  mkdirSync(ctx.paths.launchAgents, { recursive: true });
  return { ctx, r: runner };
}

describe("jobs on a stale entry", () => {
  it("heal repoints the daemon and update jobs, keeps the rest, reloads the loaded one", async () => {
    const { ctx, r } = slotted();
    const d = join(ctx.paths.launchAgents, "com.oasis.daemon.plist");
    const u = join(ctx.paths.launchAgents, "dev.oasis.update.plist");
    const h = join(ctx.paths.launchAgents, "dev.oasis.claude.ws.plist");
    writeFileSync(d, plist(SOURCE, ctx.paths.root));
    writeFileSync(u, plist(SOURCE, ctx.paths.root));
    writeFileSync(h, plist(SOURCE, ctx.paths.root));
    const lines = await healPlists(ctx);
    const want = cliEntry(ctx);
    expect(want).toContain("/app/current/daemon/dist/cli/main.js");
    expect(lines).toContain(`com.oasis.daemon: entry ${SOURCE} -> ${want}`);
    expect(readFileSync(d, "utf8")).toBe(plist(want, ctx.paths.root));
    expect(readFileSync(u, "utf8")).toBe(plist(want, ctx.paths.root));
    expect(readFileSync(h, "utf8")).toBe(plist(SOURCE, ctx.paths.root));
    expect(r.lines()).toContain("launchctl bootout gui/501/com.oasis.daemon");
    expect(r.lines().some((x) => x.startsWith("launchctl bootstrap gui/501 ") && x.endsWith("com.oasis.daemon.plist"))).toBe(true);
  });

  it("combines with a node fix", async () => {
    const { ctx } = slotted({ nodePath: "/opt/homebrew/opt/node/bin/node" });
    const d = join(ctx.paths.launchAgents, "com.oasis.daemon.plist");
    writeFileSync(d, plist(SOURCE, ctx.paths.root, "/opt/homebrew/Cellar/node/25.8.1_1/bin/node"));
    const lines = await healPlists(ctx);
    expect(lines).toHaveLength(2);
    expect(readFileSync(d, "utf8")).toContain("<string>/opt/homebrew/opt/node/bin/node</string>");
    expect(readFileSync(d, "utf8")).toContain(`<string>${cliEntry(ctx)}</string>`);
  });

  it("leaves jobs already on cliEntry alone", async () => {
    const { ctx, r } = slotted();
    const d = join(ctx.paths.launchAgents, "com.oasis.daemon.plist");
    writeFileSync(d, plist(cliEntry(ctx), ctx.paths.root));
    expect(await healPlists(ctx)).toEqual([]);
    expect(readFileSync(d, "utf8")).toBe(plist(cliEntry(ctx), ctx.paths.root));
    expect(r.lines().some((x) => /bootout|bootstrap/.test(x))).toBe(false);
  });

  it("does nothing without a live slot", () => {
    const ctx = makeCtx(root.dir(), fakeRunner(healthyMac));
    mkdirSync(ctx.paths.launchAgents, { recursive: true });
    writeFileSync(join(ctx.paths.launchAgents, "com.oasis.daemon.plist"), plist(SOURCE, ctx.paths.root));
    expect(stalePlists(ctx)).toEqual([]);
  });

  it("a dev root and the default root never touch each other's jobs", async () => {
    const { ctx: dev } = slotted();
    const home = dev.paths.userHome;
    // Same LaunchAgents folder, two roots: the default `<home>/.oasis` and the dev root.
    const defCtx: CliContext = { ...dev, paths: resolvePaths({ OASIS_USER_HOME: home }), env: { ...dev.env, OASIS_HOME: "" } };
    delete defCtx.env.OASIS_HOME;
    mkdirSync(join(defCtx.paths.app.slots, "a", "daemon", "dist", "cli"), { recursive: true });
    writeFileSync(join(defCtx.paths.app.slots, "a", "daemon", "dist", "cli", "main.js"), "");
    symlinkSync(join(defCtx.paths.app.slots, "a"), defCtx.paths.app.current);
    const d = join(home, "Library", "LaunchAgents", "com.oasis.daemon.plist");
    // A plist written by the default root has no OASIS_HOME.
    writeFileSync(d, plist(SOURCE));
    expect(stalePlists(dev)).toEqual([]);
    expect(stalePlists(defCtx).map((p) => p.label)).toEqual(["com.oasis.daemon"]);
    // A plist written by the dev root carries its OASIS_HOME.
    writeFileSync(d, plist(SOURCE, dev.paths.root));
    expect(stalePlists(defCtx)).toEqual([]);
    expect(stalePlists(dev).map((p) => p.label)).toEqual(["com.oasis.daemon"]);
  });

  it("update --finish repoints the entry", async () => {
    const { ctx } = slotted();
    const io = scriptedIo();
    const d = join(ctx.paths.launchAgents, "com.oasis.daemon.plist");
    writeFileSync(d, plist(SOURCE, ctx.paths.root));
    expect(await runUpdate({ ...ctx, io }, parseArgs(["update", "--finish"]))).toBe(0);
    expect(readFileSync(d, "utf8")).toContain(`<string>${cliEntry(ctx)}</string>`);
    expect(io.out.some((l) => l.startsWith("job: repointed com.oasis.daemon: entry "))).toBe(true);
  });

  it("doctor fails on it and names the fix", async () => {
    const { ctx } = slotted();
    writeFileSync(join(ctx.paths.launchAgents, "com.oasis.daemon.plist"), plist(SOURCE, ctx.paths.root));
    const io = scriptedIo();
    await runDoctor({ ...ctx, io });
    const out = io.out.join("\n");
    expect(out).toContain(`daemon job runs ${SOURCE}, not the installed build`);
    expect(out).toContain("Run: oasis update");
  });
});
