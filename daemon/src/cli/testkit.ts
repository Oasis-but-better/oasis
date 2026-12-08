// Test helpers: a fake Runner and a context rooted in a temp dir. Not imported by production code.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { fixedClock } from "../core/clock.ts";
import type { CliContext, Io } from "./context.ts";
import { resolvePaths } from "./paths.ts";
import type { RunOptions, RunResult, Runner } from "./runner.ts";

export type Handler = (cmd: string, args: readonly string[], opts: RunOptions) => RunResult | undefined;
export const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
export const bad = (stderr = "failed", code = 1): RunResult => ({ code, stdout: "", stderr });
export const absent: RunResult = { code: 127, stdout: "", stderr: "not found", notFound: true };

export interface Call { cmd: string; args: readonly string[]; opts: RunOptions }
export type FakeRunner = Runner & { calls: Call[]; lines: () => string[] };

export function fakeRunner(handler: Handler = () => undefined): FakeRunner {
  const calls: Call[] = [];
  return {
    calls,
    lines: () => calls.map((c) => [c.cmd, ...c.args].join(" ")),
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts });
      return handler(cmd, args, opts) ?? ok();
    },
  };
}

export const AGY_OK = JSON.stringify({ status: "SUCCESS", response: "Limit Remaining: 80%" });

/** A desktop Mac with everything installed and signed in. */
export const healthyMac: Handler = (cmd, args) => {
  if (cmd === "tailscale") return ok(JSON.stringify({ BackendState: "Running" }));
  if (cmd === "pmset" && args[0] === "-g" && args[1] === "batt") return ok("Now drawing from 'AC Power'\n");
  if (cmd === "agy" && args[0] === "-p") return ok(AGY_OK);
  if (cmd === "launchctl" && args[0] === "print") return bad("not loaded", 113);
  if (cmd === "df") return ok("Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/disk3 976490576 100 209715200 20% /\n");
  return undefined;
};

export function scriptedIo(answers: { asks?: string[]; confirms?: boolean[]; secrets?: string[] } = {}): Io & { out: string[] } {
  const out: string[] = [];
  const asks = [...(answers.asks ?? [])];
  const confirms = [...(answers.confirms ?? [])];
  const secrets = [...(answers.secrets ?? [])];
  return {
    out,
    say: (l = "") => void out.push(l),
    ask: async () => asks.shift() ?? "",
    confirm: async (_q, d = true) => confirms.shift() ?? d,
    secret: async () => secrets.shift() ?? "",
  };
}

export const tmpRoot = (): { dir: () => string } => {
  let root = "";
  beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "oasis-cli-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  return { dir: () => root };
};

export function makeCtx(root: string, runner: Runner, io: Io = scriptedIo(), over: Partial<CliContext> = {}): CliContext {
  const env = { OASIS_HOME: join(root, "oasis"), OASIS_USER_HOME: join(root, "user"), PATH: "/usr/bin:/bin" };
  return {
    paths: resolvePaths(env),
    runner,
    io,
    env,
    clock: fixedClock(),
    uid: 501,
    hostname: "mac-mini",
    nodePath: "/usr/local/bin/node",
    entry: "/opt/oasis/daemon/dist/cli/main.js",
    version: "0.0.0-test",
    sleep: async () => {},
    spawnDetached: () => 0,
    ...over,
  };
}
