// Process runner: whole process group dies, SIGKILL escalation, environment allowlist.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildEnv, runToEnd, spawnRunner } from "./process.ts";

const dir = mkdtempSync(join(tmpdir(), "oasis-e-proc-"));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
};

/** A CLI that starts a grandchild sleeper, prints its pid, then does `tail`. */
function script(tail: string): string {
  const file = join(dir, `s-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, `
import { spawn } from "node:child_process";
const g = spawn("sleep", ["300"], { stdio: "ignore" });
console.log(g.pid);
${tail}
`);
  return file;
}

async function firstLine(p: ReturnType<typeof spawnRunner>): Promise<string> {
  for await (const l of p.lines) return l;
  return "";
}

describe("process groups", () => {
  it("kill() takes down the worker and its grandchild", async () => {
    const p = spawnRunner({ cmd: process.execPath, args: [script("setInterval(() => {}, 1000);")], cwd: dir });
    const gpid = Number(await firstLine(p));
    expect(alive(gpid)).toBe(true);
    p.kill();
    await p.exited;
    await until(() => !alive(gpid));
    expect(alive(gpid)).toBe(false);
  });

  it("escalates to SIGKILL when the worker ignores SIGTERM", async () => {
    const p = spawnRunner({
      cmd: process.execPath, args: [script('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);')], cwd: dir, killGraceMs: 200,
    });
    const gpid = Number(await firstLine(p));
    await new Promise((r) => setTimeout(r, 400)); // let the SIGTERM handler install
    p.kill();
    const exit = await p.exited;
    expect(exit.signal).toBe("SIGKILL");
    await until(() => !alive(gpid));
    expect(alive(gpid)).toBe(false);
  });

  it("a crash leaves no grandchild behind", async () => {
    const p = spawnRunner({ cmd: process.execPath, args: [script("process.exit(1);")], cwd: dir });
    const gpid = Number(await firstLine(p));
    await p.exited;
    await until(() => !alive(gpid));
    expect(alive(gpid)).toBe(false);
  });
});

describe("environment", () => {
  it("passes only the allowlist plus spec.env", async () => {
    process.env.OASIS_LEAK_TEST = "leak";
    try {
      const r = await runToEnd(spawnRunner, {
        cmd: "/bin/sh", args: ["-c", 'echo "[$OASIS_LEAK_TEST][$KEEP][${PATH:+path}][${HOME:+home}]"'], cwd: dir, env: { KEEP: "yes" },
      });
      expect(r.output.trim()).toBe("[][yes][path][home]");
    } finally {
      delete process.env.OASIS_LEAK_TEST;
    }
  });

  it("buildEnv keeps exactly the listed names", () => {
    const env = buildEnv({ X: "1" }, { PATH: "/bin", HOME: "/h", USER: "u", LANG: "C", TMPDIR: "/t", SHELL: "/bin/sh", TERM: "xterm", SECRET: "s", ANTHROPIC_API_KEY: "k" });
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "SHELL", "TERM", "TMPDIR", "USER", "X"]);
  });
});
