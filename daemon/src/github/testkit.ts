// Test helpers for streams F: real local git (bare "remote" plus clones) and a fake `gh` runner.
// No network. Not imported by production code.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { CommandHandler } from "../core/index.ts";
import { createBus } from "../core/bus.ts";
import { fixedClock } from "../core/clock.ts";
import type { BusTopics } from "../core/index.ts";
import { Store } from "../store/index.ts";
import type { Runner } from "./exec.ts";

process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Test";
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function tmp(prefix = "oasis-f-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function commitFile(dir: string, file: string, text: string, msg = `edit ${file}`): void {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(dir, "add", file);
  sh(dir, "commit", "-m", msg);
}

/** A bare repo on `main` holding one commit, standing in for GitHub. */
export function makeRemote(base: string, name: string): string {
  const bare = join(base, `${name}.git`);
  sh(base, "init", "--bare", "-b", "main", bare);
  const seed = join(base, `${name}-seed`);
  sh(base, "clone", bare, seed);
  sh(seed, "checkout", "-b", "main");
  commitFile(seed, "README.md", `# ${name}\n`, "init");
  sh(seed, "push", "origin", "main");
  return bare;
}

export interface FakeGh {
  run: Runner;
  /** Every call as one space-joined line. */
  calls: string[];
  remotes: Map<string, string>;
  /** PR number -> branch. Register before `pr merge`. */
  prs: Map<number, { repo: string; branch: string; state?: "OPEN" | "MERGED" | "CLOSED" }>;
  methods: { squash: boolean; merge: boolean; rebase: boolean };
}

/** Fake `gh`. `repo clone`/`create` and `pr merge` act on the local bare remotes with real git. */
export function fakeGh(base: string): FakeGh {
  const f: FakeGh = {
    calls: [], remotes: new Map(), prs: new Map(), methods: { squash: true, merge: true, rebase: false },
    run: async () => ({ stdout: "", stderr: "" }),
  };
  let nextPr = 100;
  const flag = (args: string[], name: string): string | undefined => args[args.indexOf(name) + 1];
  f.run = async (args, opts = {}) => {
    f.calls.push(args.join(" "));
    const ok = (stdout = "") => ({ stdout, stderr: "" });
    const [a, b] = args;
    if (a === "repo" && b === "clone") {
      const bare = f.remotes.get(args[2] as string);
      if (!bare) throw new Error(`fake gh: no remote ${args[2]}`);
      sh(opts.cwd ?? base, "clone", bare, args[3] as string);
      sh(resolve(opts.cwd ?? base, args[3] as string), "remote", "set-url", "origin", `https://github.com/${args[2]}.git`);
      return ok();
    }
    if (a === "repo" && b === "create") {
      const slug = (args[2] as string).includes("/") ? (args[2] as string) : `me/${args[2]}`;
      const name = basename(slug);
      const bare = join(base, `${name}-created.git`);
      sh(base, "init", "--bare", "-b", "main", bare);
      f.remotes.set(slug, bare);
      sh(opts.cwd ?? base, "clone", bare, name);
      sh(join(opts.cwd ?? base, name), "remote", "set-url", "origin", `https://github.com/${slug}.git`);
      return ok();
    }
    if (a === "repo" && b === "view") {
      return ok(JSON.stringify({
        squashMergeAllowed: f.methods.squash, mergeCommitAllowed: f.methods.merge, rebaseMergeAllowed: f.methods.rebase,
      }));
    }
    if (a === "pr" && b === "create") {
      const n = nextPr++;
      f.prs.set(n, { repo: flag(args, "--repo") as string, branch: flag(args, "--head") as string });
      return ok(`https://github.com/${flag(args, "--repo")}/pull/${n}\n`);
    }
    if (a === "pr" && b === "merge") {
      const pr = f.prs.get(Number(args[2]));
      if (!pr) throw new Error(`fake gh: unknown PR ${args[2]}`);
      const bare = f.remotes.get(pr.repo) as string;
      const work = tmp("oasis-f-merge-");
      sh(work, "clone", bare, "w");
      const w = join(work, "w");
      sh(w, "merge", "--no-ff", "-m", `Merge ${pr.branch}`, `origin/${pr.branch}`);
      sh(w, "push", "origin", "main");
      pr.state = "MERGED";
      return ok();
    }
    if (a === "pr" && b === "close") {
      const pr = f.prs.get(Number(args[2]));
      if (pr) pr.state = "CLOSED";
      return ok();
    }
    if (a === "pr" && b === "view") {
      const n = Number(args[2]);
      const pr = f.prs.get(n);
      if (!pr) throw new Error(`fake gh: unknown PR ${args[2]}`);
      return ok(JSON.stringify({
        number: n,
        title: `t${n}`,
        author: { login: "you" },
        state: pr.state ?? "OPEN",
        isDraft: false,
        headRefName: pr.branch,
        baseRefName: "main",
        body: "",
        createdAt: "2026-11-26T00:00:00Z",
        updatedAt: "2026-11-26T00:00:00Z",
        additions: 1,
        deletions: 0,
        files: [],
        reviews: [],
        statusCheckRollup: [],
      }));
    }
    if (a === "pr" && b === "diff") {
      return ok(
        "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n+more\n",
      );
    }
    if (a === "pr" && b === "list") {
      const rows = [...f.prs].map(([number, p]) => ({ number, title: `t${number}`, headRefName: p.branch, baseRefName: "main", state: "OPEN" }));
      return ok(JSON.stringify(rows));
    }
    return ok(); // pr close, pr edit
  };
  return f;
}

export interface Harness {
  dir: string;
  store: Store;
  bus: ReturnType<typeof createBus<BusTopics>>;
  states: BusTopics["state"][];
  close(): void;
}

export function harness(): Harness {
  const dir = tmp("oasis-f-store-");
  const store = new Store({ dataDir: dir, clock: fixedClock() });
  const bus = createBus<BusTopics>();
  const states: BusTopics["state"][] = [];
  bus.on("state", (s) => states.push(s));
  return { dir, store, bus, states, close: () => store.close() };
}

let seq = 0;

/** What the router does: prepare outside the transaction, apply inside `runCommand`. */
export async function exec(h: Harness, handler: CommandHandler<never, never>, args: unknown, id = `cmd-${++seq}`): Promise<unknown> {
  const ctx = { store: h.store, clock: fixedClock(), bus: h.bus };
  const hh = handler as unknown as CommandHandler<"workspace.create", unknown>;
  const prepared = hh.prepare ? await hh.prepare(args as never, ctx) : undefined;
  return h.store.runCommand(id, (tx) => hh.apply(tx, args as never, prepared, ctx)).result;
}

/** An untracked file, so `git status` is dirty. */
export function writeDirty(dir: string, file: string): void {
  writeFileSync(join(dir, file), "dirty\n");
}
