import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { bundledCliPath, findDesktopApp, readDesktopApp, resolveCli, type AppFs } from "./desktopApps.ts";

/** A fake disk: every path in `files` exists; a folder lists the next path part of each file under it. */
const disk = (...files: string[]): AppFs => ({
  exists: (p) => files.some((f) => f === p || f.startsWith(`${p}/`)),
  list: (p) => [...new Set(files.filter((f) => f.startsWith(`${p}/`)).map((f) => f.slice(p.length + 1).split("/")[0]!))],
});
const HOME = "/Users/me";
const CLAUDE_CODE = `${HOME}/Library/Application Support/Claude/claude-code`;
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const absent: RunResult = { code: 127, stdout: "", stderr: "", notFound: true };
const runner = (table: Record<string, RunResult>, ran: string[] = []): Runner => ({
  run: async (cmd, args) => (ran.push(`${cmd} ${args.join(" ")}`), table[`${cmd} ${args.join(" ")}`] ?? absent),
});

describe("findDesktopApp", () => {
  it("finds each vendor's app in /Applications, and in ~/Applications", () => {
    const fs = disk("/Applications/Claude.app/Contents/Info.plist", `${HOME}/Applications/Antigravity.app/Contents/Info.plist`);
    expect(findDesktopApp("claude-code", fs, HOME)).toEqual({ name: "Claude", path: "/Applications/Claude.app" });
    expect(findDesktopApp("antigravity", fs, HOME)).toEqual({ name: "Antigravity", path: `${HOME}/Applications/Antigravity.app` });
  });

  it("never mistakes Antigravity IDE for Antigravity", () => {
    expect(findDesktopApp("antigravity", disk("/Applications/Antigravity IDE.app/Contents/Info.plist"), HOME)).toBeUndefined();
  });

  it("reads the version from Info.plist without launching the app", async () => {
    const ran: string[] = [];
    const run = runner({ "/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/Claude.app/Contents/Info.plist": ok("6.28899.6\n") }, ran);
    expect(await readDesktopApp(run, "claude-code", disk("/Applications/Claude.app/Contents/Info.plist"), HOME)).toEqual({ name: "Claude", version: "6.28899.6" });
    expect(ran).toEqual(["/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/Claude.app/Contents/Info.plist"]);
    expect(await readDesktopApp(runner({}), "antigravity", disk("/Applications/Antigravity.app/Contents/Info.plist"), HOME)).toEqual({ name: "Antigravity" });
    expect(await readDesktopApp(runner({}), "claude-code", disk(), HOME)).toBeUndefined();
  });
});

describe("bundled CLIs", () => {
  it("picks Claude's newest version by number, under its build folder", () => {
    const bin = (v: string, build: string) => `${CLAUDE_CODE}/${v}/${build}/claude.app/Contents/MacOS/claude`;
    const fs = disk(bin("2.1.9", "aaa"), bin("2.1.330", "bbb"), bin("2.1.325", "ccc"), `${CLAUDE_CODE}/notes.txt`);
    expect(bundledCliPath("claude-code", fs, HOME)).toBe(bin("2.1.330", "bbb"));
    expect(bundledCliPath("claude-code", disk(), HOME)).toBeUndefined();
  });

  it("falls back to an older version when the newest folder holds no CLI", () => {
    const old = `${CLAUDE_CODE}/2.1.325/x/claude.app/Contents/MacOS/claude`;
    expect(bundledCliPath("claude-code", disk(old, `${CLAUDE_CODE}/2.1.330/x/other`), HOME)).toBe(old);
  });

  it("gives Antigravity no bundled CLI", () => {
    expect(bundledCliPath("antigravity", disk("/Applications/Antigravity.app/Contents/Resources/agy"), HOME)).toBeUndefined();
  });

  it("uses the CLI on PATH when there is one, and the bundled one only when PATH has none", async () => {
    const bundled = `${CLAUDE_CODE}/2.1.330/b/claude.app/Contents/MacOS/claude`;
    const fs = disk(bundled);
    const ran: string[] = [];
    const onPath = await resolveCli(runner({ "claude --version": ok("2.1.1\n") }, ran), "claude-code", "claude", fs, HOME);
    expect(onPath.bin).toBe("claude");
    expect(ran).toEqual(["claude --version"]);
    const via = await resolveCli(runner({ [`${bundled} --version`]: ok("2.1.330\n") }), "claude-code", "claude", fs, HOME);
    expect(via).toMatchObject({ bin: bundled, version: { code: 0 } });
    expect((await resolveCli(runner({}), "claude-code", "claude", disk(), HOME)).bin).toBe("claude");
    // The native installers' folder wins over the app's bundled CLI, and PATH wins over both.
    const local = `${HOME}/.local/bin/claude`;
    const viaLocal = await resolveCli(runner({ [`${local} --version`]: ok("2.1.400\n"), [`${bundled} --version`]: ok("2.1.330\n") }), "claude-code", "claude", disk(local, bundled), HOME);
    expect(viaLocal).toMatchObject({ bin: local, version: { code: 0 } });
    expect((await resolveCli(runner({ "agy --version": ok("1.5.14\n") }), "antigravity", "agy", disk(`${HOME}/.local/bin/agy`), HOME)).bin).toBe("agy");
    expect((await resolveCli(runner({ [`${HOME}/.local/bin/agy --version`]: ok("1.5.14\n") }), "antigravity", "agy", disk(`${HOME}/.local/bin/agy`), HOME)).bin).toBe(`${HOME}/.local/bin/agy`);
    expect((await resolveCli(runner({}), "antigravity", "agy", disk("/Applications/Antigravity.app/Contents/Info.plist"), HOME)).version.notFound).toBe(true);
  });
});
