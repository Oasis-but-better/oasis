#!/usr/bin/env node
// Fake vendor CLI: replays a recorded NDJSON stream to stdout, one line at a time.
//
//   node fakeWorkerCli.mjs <file.ndjson> [--delay <ms>] [--exit <code>]
//
// Lines go to stdout unchanged. Extra args (the flags a real CLI would get) are ignored, so an adapter
// can launch it in place of `claude`, `codex` or `agy`. Stdin is not read.

import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--") && a.endsWith(".ndjson"));
const flag = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};

if (!file) {
  console.error("usage: fakeWorkerCli.mjs <file.ndjson> [--delay <ms>] [--exit <code>]");
  process.exit(2);
}

const delay = flag("--delay", 0);
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  if (delay > 0) await sleep(delay);
  process.stdout.write(line + "\n");
}
process.exit(flag("--exit", 0));
