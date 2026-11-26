// `oasis logs`: prints and optionally follows ~/.oasis/logs/daemon.log.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CliContext } from "./context.ts";

export interface LogsOptions {
  follow?: boolean;
  tail?: number;
  pollMs?: number;
  shouldStop?: () => boolean;
}

export async function runLogs(ctx: CliContext, opts: LogsOptions, write: (line: string) => void = (l) => ctx.io.say(l)): Promise<void> {
  const file = join(ctx.paths.logs, "daemon.log");
  if (!existsSync(file)) {
    if (!opts.follow) return;
  }
  let offset = 0;
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    offset = Buffer.byteLength(text);
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const shown = opts.tail !== undefined ? lines.slice(Math.max(0, lines.length - opts.tail)) : lines;
    for (const l of shown) write(l);
  }
  if (!opts.follow) return;
  while (!opts.shouldStop?.()) {
    await ctx.sleep(opts.pollMs ?? 500);
    if (!existsSync(file)) continue;
    const size = statSync(file).size;
    if (size < offset) offset = 0;
    if (size === offset) continue;
    const buf = readFileSync(file);
    const chunk = buf.subarray(offset).toString("utf8");
    offset = buf.length;
    const lines = chunk.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (const l of lines) write(l);
  }
}
