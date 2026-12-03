// The streaming spawner with real processes: a grandchild that holds stdout must not keep a run alive.

import { afterEach, describe, expect, it } from "vitest";
import { spawnAgent } from "./spawn.ts";

const strays: number[] = [];
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
afterEach(() => {
  for (const pid of strays.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
});

const within = <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> =>
  Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms).unref())]);

describe("spawnAgent", () => {
  it("kill reaches the whole process group, so a grandchild holding stdout dies too", async () => {
    const lines: string[] = [];
    const p = spawnAgent({ file: "/bin/sh", args: ["-c", "sleep 30 & echo $!; wait"], env: {}, stdin: "ignore" }, {
      cwd: process.cwd(), onLine: (l) => lines.push(l), onStderrLine: () => undefined,
    });
    while (lines.length === 0) await new Promise((r) => setTimeout(r, 5));
    const grandchild = Number(lines[0]);
    strays.push(grandchild);
    p.kill("SIGKILL");
    const exit = await within(p.exited, 5_000);
    expect(exit).toMatchObject({ signal: "SIGKILL" });
    await new Promise((r) => setTimeout(r, 50));
    expect(alive(grandchild)).toBe(false);
  });

  it("resolves after the process exits even when a detached grandchild keeps stdout open", async () => {
    const lines: string[] = [];
    const script = "const c = require('node:child_process').spawn('sleep', ['30'], { stdio: 'inherit', detached: true }); console.log(c.pid); c.unref();";
    const p = spawnAgent({ file: process.execPath, args: ["-e", script], env: {}, stdin: "ignore" }, {
      cwd: process.cwd(), onLine: (l) => lines.push(l), onStderrLine: () => undefined,
    });
    const exit = await within(p.exited, 8_000);
    for (const l of lines) strays.push(Number(l));
    expect(exit).toEqual({ code: 0, signal: null });
    expect(lines).toHaveLength(1);
  });
});
