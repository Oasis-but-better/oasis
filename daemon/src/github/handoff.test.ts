// Handover git plumbing on real temp repos and a local bare origin. No network, never GitHub.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HandoffReceiveResult, HandoffSaved, Repo, Workspace } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import { HandoffError, readWorkspaceStatus, receiveHandoff, saveHandoff, stamp, type ReceiveDeps, type SaveDeps } from "./handoff.ts";
import { commitFile, makeRemote, sh, tmp } from "./testkit.ts";

let base: string;
let data: string;
beforeEach(() => {
  base = tmp("oasis-handoff-");
  data = join(base, "data");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const NOW = "2026-12-04T10:15:00.000Z";
const CARRIER = "oasis/handoff/app-20261204-101500Z";
const env = (id: string, name: string, over: Partial<ReceiveDeps> = {}): ReceiveDeps => ({
  dataDir: join(data, id), machine: { id, name }, clock: fixedClock(NOW), runActive: () => false, ...over,
});
const src = (over: Partial<SaveDeps> = {}) => env("studio", "Studio", over);
const dst = (over: Partial<ReceiveDeps> = {}): ReceiveDeps => env("mini", "Mini", over);

/** A workspace of one or more repos at `paths`, ids `acme/<name>`. */
function workspace(paths: Record<string, string>): Workspace {
  const repos: Repo[] = Object.entries(paths).map(([id, path]) => ({ id, workspace: "app", path, check: null, default_branch: "main" }));
  return { id: "app", name: "App", folder: base, repos, archived: false };
}
const one = (path: string) => workspace({ "acme/widgets": path });

function clone(origin: string, name: string): string {
  const dir = join(base, name);
  sh(base, "clone", origin, dir);
  return dir;
}

/** `git status --porcelain=v1 -uall` untrimmed: the first column can be a space. */
const st = (dir: string): string =>
  execFileSync("git", ["status", "--porcelain=v1", "-uall"], { cwd: dir, encoding: "utf8" }).replace(/\n$/, "");

/** Everything the spec says a save must leave alone. */
function frozen(dir: string) {
  const files: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files[p.slice(dir.length)] = createHash("sha1").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return {
    status: sh(dir, "status", "--porcelain=v2", "--branch"),
    head: sh(dir, "rev-parse", "HEAD"),
    refs: sh(dir, "for-each-ref"),
    index: readFileSync(join(dir, ".git", "index")).toString("hex"),
    files,
    stash: sh(dir, "stash", "list"),
  };
}

/** `git status --porcelain=v1 -uall`, reduced to path and kind so staged and unstaged columns do not matter. */
function kinds(dir: string): string[] {
  return st(dir).split("\n").filter(Boolean).map((l) => {
    const xy = l.slice(0, 2);
    const kind = xy === "??" || xy.includes("A") ? "new" : xy.includes("D") ? "deleted" : "modified";
    return `${kind} ${l.slice(3)}`;
  }).sort();
}

const lsRemote = (origin: string) => sh(base, "ls-remote", origin);
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HandoffError);
    return (e as HandoffError).message;
  }
  throw new Error("expected a HandoffError");
};
const received = (r: HandoffReceiveResult) => {
  if (!r.received) throw new Error(`not received: ${JSON.stringify(r)}`);
  return r;
};
const toReceive = (saved: HandoffSaved, over: Partial<{ save_local: boolean; branch: string }> = {}) => ({
  branch: over.branch ?? saved.branch, repos: saved.repos, ...(over.save_local ? { save_local: true } : {}),
});

/** A source on `feat/x` with one unpushed commit, then every kind of change. */
function dirtySource(origin: string): string {
  const s = clone(origin, "src");
  sh(s, "checkout", "-b", "feat/x");
  commitFile(s, ".gitignore", ".env\nbuild/\n");
  commitFile(s, "a.txt", "one\n");
  commitFile(s, "gone.txt", "bye\n");
  commitFile(s, "staged.txt", "s1\n");
  sh(s, "push", "origin", "feat/x");
  commitFile(s, "local.txt", "unpushed commit\n");
  writeFileSync(join(s, "a.txt"), "one\ntwo\n"); // unstaged edit
  writeFileSync(join(s, "staged.txt"), "s1\ns2\n");
  sh(s, "add", "staged.txt"); // staged edit
  sh(s, "rm", "-q", "gone.txt"); // staged deletion
  writeFileSync(join(s, "new.txt"), "brand new\n"); // untracked
  mkdirSync(join(s, "dir/deep"), { recursive: true });
  writeFileSync(join(s, "dir/deep/n.txt"), "deep\n"); // untracked, nested
  writeFileSync(join(s, "staged-new.txt"), "x\n");
  sh(s, "add", "staged-new.txt"); // staged new file
  writeFileSync(join(s, ".env"), "TOKEN=secret\n"); // ignored by .gitignore
  mkdirSync(join(s, "build"));
  writeFileSync(join(s, "build/out.bin"), "bin\n"); // ignored dir
  writeFileSync(join(s, ".git/info/exclude"), "private.txt\n");
  writeFileSync(join(s, "private.txt"), "mine\n"); // ignored by info/exclude
  return s;
}

describe("handoff.save and receive: the work", () => {
  it("items 9, 10, 12: the source stays as it was, ignored files stay out, the target gets the same changes", async () => {
    const origin = makeRemote(base, "widgets");
    const s = dirtySource(origin);
    const t = clone(origin, "dst");
    const before = frozen(s);
    const beforeMtime = statSync(join(s, ".git", "index")).mtimeMs;

    const saved = await saveHandoff(src(), one(s));
    const afterMtime = statSync(join(s, ".git", "index")).mtimeMs;
    expect(saved).toMatchObject({ workspace: "app", branch: CARRIER, created_at: NOW, skipped: [] });
    const r = saved.repos[0]!;
    expect(r).toMatchObject({ repo: "acme/widgets", kind: "snapshot", source_branch: "feat/x", base: before.head });

    // 9: nothing of the source moved (the carrier branch is on origin only).
    expect(frozen(s)).toEqual(before);
    expect(afterMtime).toBe(beforeMtime); // the real index file was not even rewritten
    expect(existsSync(join(data, "studio", "handoff")) ? readdirSync(join(data, "studio", "handoff")) : []).toEqual([]);

    // 10: tracked changes (staged and unstaged), the deletion, untracked files; never an ignored file.
    const tree = sh(origin, "ls-tree", "-r", "--name-only", r.commit).split("\n");
    expect(tree).toContain("new.txt");
    expect(tree).toContain("dir/deep/n.txt");
    expect(tree).toContain("staged-new.txt");
    expect(tree).toContain("local.txt");
    expect(tree).not.toContain("gone.txt");
    for (const hidden of [".env", "build/out.bin", "private.txt"]) expect(tree).not.toContain(hidden);
    expect(sh(origin, "show", `${r.commit}:a.txt`)).toBe("one\ntwo");
    expect(sh(origin, "show", `${r.commit}:staged.txt`)).toBe("s1\ns2");
    expect(sh(origin, "rev-parse", `${r.commit}^`)).toBe(r.base);
    expect(sh(origin, "log", "-1", "--format=%B", r.commit)).toBe(
      `Oasis handoff from Studio\n\nWorkspace: app\nSource branch: feat/x\nBase: ${r.base}`,
    );
    expect(sh(origin, "rev-parse", `refs/heads/${CARRIER}`)).toBe(r.commit);

    // 12: the target is on the source's branch at its base, the snapshot uncommitted.
    const got = received(await receiveHandoff(dst(), one(t), toReceive(saved)));
    expect(got).toMatchObject({ carrier_deleted: true, repos: [{ repo: "acme/widgets", branch: "feat/x", commit: r.commit }] });
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("feat/x");
    expect(sh(t, "rev-parse", "HEAD")).toBe(r.base);
    expect(sh(t, "log", "-1", "--format=%s")).toBe("edit local.txt");
    expect(kinds(t)).toEqual(kinds(s));
    expect(kinds(t)).toEqual(["deleted gone.txt", "modified a.txt", "modified staged.txt", "new dir/deep/n.txt", "new new.txt", "new staged-new.txt"]);
    expect(sh(t, "diff", "--cached", "--name-only")).toBe(""); // the index equals HEAD
    for (const f of ["a.txt", "staged.txt", "new.txt", "dir/deep/n.txt"]) expect(readFileSync(join(t, f), "utf8")).toBe(readFileSync(join(s, f), "utf8"));
    expect(existsSync(join(t, ".env"))).toBe(false);
    expect(sh(t, "rev-parse", "--abbrev-ref", "feat/x@{upstream}")).toBe("origin/feat/x");

    // 12a: the carrier is gone from origin and from the target's remote-tracking refs.
    expect(lsRemote(origin)).not.toContain("oasis/handoff");
    expect(sh(t, "for-each-ref", "refs/remotes/origin/oasis")).toBe("");
    expect(lsRemote(origin)).not.toContain("oasis/saved");
  });

  it("a snapshot with a deleted file, a new file and an edit gives the same status on the target", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    commitFile(s, "keep.txt", "k\n");
    commitFile(s, "del.txt", "d\n");
    sh(s, "push", "origin", "main");
    const t = clone(origin, "dst");
    writeFileSync(join(s, "keep.txt"), "k\nk2\n");
    rmSync(join(s, "del.txt"));
    writeFileSync(join(s, "fresh.txt"), "f\n");
    const saved = await saveHandoff(src(), one(s));
    received(await receiveHandoff(dst(), one(t), toReceive(saved)));
    expect(st(t)).toBe(" D del.txt\n M keep.txt\n?? fresh.txt");
    expect(kinds(t)).toEqual(kinds(s));
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("main");
  });

  it("kind head: a clean tree with commits on no remote branch goes over as it is", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    sh(s, "checkout", "-b", "feat/y");
    commitFile(s, "y.txt", "y\n");
    const t = clone(origin, "dst");
    const saved = await saveHandoff(src(), one(s));
    const r = saved.repos[0]!;
    expect(r).toMatchObject({ kind: "head", commit: sh(s, "rev-parse", "HEAD"), source_branch: "feat/y" });
    expect(sh(origin, "rev-parse", `refs/heads/${CARRIER}`)).toBe(r.commit);
    // The push leaves no remote-tracking ref behind, so the commit still counts as unpushed.
    expect(sh(s, "for-each-ref", "refs/remotes/origin/oasis")).toBe("");
    expect((await saveHandoff(src(), one(s))).repos[0]).toMatchObject({ kind: "head", commit: r.commit });
    received(await receiveHandoff(dst(), one(t), toReceive(saved)));
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("feat/y");
    expect(sh(t, "rev-parse", "HEAD")).toBe(r.commit);
    expect(st(t)).toBe("");
  });

  it("leaves a repo alone that was clean on the source, on both sides", async () => {
    const o1 = makeRemote(base, "widgets");
    const o2 = makeRemote(base, "gadgets");
    const s1 = clone(o1, "src1");
    const s2 = clone(o2, "src2");
    const t1 = clone(o1, "dst1");
    const t2 = clone(o2, "dst2");
    sh(t2, "checkout", "-b", "other");
    const t2Before = frozen(t2);
    writeFileSync(join(s1, "w.txt"), "w\n");
    const saved = await saveHandoff(src(), workspace({ "acme/widgets": s1, "acme/gadgets": s2 }));
    expect(saved.repos.map((r) => r.repo)).toEqual(["acme/widgets"]);
    expect(saved.skipped).toEqual([{ repo: "acme/gadgets", reason: "clean" }]);
    expect(lsRemote(o2)).not.toContain("oasis/handoff");
    received(await receiveHandoff(dst(), workspace({ "acme/widgets": t1, "acme/gadgets": t2 }), toReceive(saved)));
    expect(frozen(t2)).toEqual(t2Before);
  });

  it("saves several repos under one carrier name, and skips a local/ repo as not_github", async () => {
    const o1 = makeRemote(base, "widgets");
    const o2 = makeRemote(base, "gadgets");
    const s1 = clone(o1, "src1");
    const s2 = clone(o2, "src2");
    const loose = join(base, "loose");
    sh(base, "init", "-q", loose);
    writeFileSync(join(loose, "x"), "x");
    writeFileSync(join(s1, "w.txt"), "w\n");
    writeFileSync(join(s2, "g.txt"), "g\n");
    const ws = workspace({ "acme/widgets": s1, "acme/gadgets": s2, "local/loose": loose });
    const saved = await saveHandoff(src(), ws);
    expect(saved.repos.map((r) => r.repo)).toEqual(["acme/widgets", "acme/gadgets"]);
    expect(saved.skipped).toEqual([{ repo: "local/loose", reason: "not_github" }]);
    expect(lsRemote(o1)).toContain(`refs/heads/${CARRIER}`);
    expect(lsRemote(o2)).toContain(`refs/heads/${CARRIER}`);
    // `repos` limits the save.
    const only = await saveHandoff(src(), ws, ["acme/gadgets"]);
    expect(only.repos.map((r) => r.repo)).toEqual(["acme/gadgets"]);
    expect(only.skipped).toEqual([]);
  });

  it("a detached HEAD works: source_branch is absent and the target gets a local oasis/handoff branch", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    const t = clone(origin, "dst");
    sh(s, "checkout", "--detach");
    writeFileSync(join(s, "README.md"), "# edited\n");
    const saved = await saveHandoff(src(), one(s));
    expect(saved.repos[0]).not.toHaveProperty("source_branch");
    expect(saved.repos[0]!.base).toBe(sh(s, "rev-parse", "HEAD"));
    expect(sh(origin, "show", `${saved.repos[0]!.commit}:README.md`)).toBe("# edited");
    const got = received(await receiveHandoff(dst(), one(t), toReceive(saved)));
    expect(got.repos[0]!.branch).toBe(CARRIER); // the target's own clock, here the same second
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe(CARRIER);
    expect(sh(t, "rev-parse", "HEAD")).toBe(saved.repos[0]!.base);
    expect(st(t)).toBe(" M README.md");
  });

  it("an unborn HEAD works: the commit has no parent and the target starts the same branch", async () => {
    const bare = join(base, "fresh.git");
    sh(base, "init", "--bare", "-q", "-b", "main", bare);
    const s = join(base, "src");
    sh(base, "init", "-q", "-b", "main", s);
    sh(s, "remote", "add", "origin", bare);
    writeFileSync(join(s, "a.txt"), "a\n");
    writeFileSync(join(s, "b.txt"), "b\n");
    const t = join(base, "dst");
    sh(base, "init", "-q", "-b", "main", t);
    sh(t, "remote", "add", "origin", bare);
    const ws = (p: string) => workspace({ "acme/fresh": p });
    const saved = await saveHandoff(src(), ws(s));
    const r = saved.repos[0]!;
    expect(r).toMatchObject({ kind: "snapshot", source_branch: "main" });
    expect(r).not.toHaveProperty("base");
    expect(sh(bare, "rev-list", "--parents", "-n1", r.commit)).toBe(r.commit);
    expect(st(s)).toBe("?? a.txt\n?? b.txt");
    received(await receiveHandoff(dst(), ws(t), toReceive(saved)));
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(st(t)).toBe("?? a.txt\n?? b.txt");
    expect(readFileSync(join(t, "a.txt"), "utf8")).toBe("a\n");
  });
});

describe("handoff.save: failures", () => {
  it("handoff_nothing when every repo is clean", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    expect(await code(saveHandoff(src(), one(s)))).toBe("handoff_nothing");
    expect(lsRemote(origin)).not.toContain("oasis/handoff");
  });

  it("handoff_no_origin", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    sh(s, "remote", "remove", "origin");
    writeFileSync(join(s, "x.txt"), "x");
    expect(await code(saveHandoff(src(), one(s)))).toBe("handoff_no_origin: acme/widgets");
  });

  it("handoff_run_active, before anything is pushed", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    writeFileSync(join(s, "x.txt"), "x");
    const asked: string[] = [];
    expect(await code(saveHandoff(src({ runActive: (w) => (asked.push(w), true) }), one(s)))).toMatch(/^handoff_run_active/);
    expect(asked).toEqual(["app"]);
    expect(lsRemote(origin)).not.toContain("oasis/handoff");
  });

  it("handoff_unknown_repo, on save and on receive", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    const t = clone(origin, "dst");
    writeFileSync(join(s, "x.txt"), "x");
    expect(await code(saveHandoff(src(), one(s), ["acme/nope"]))).toBe("handoff_unknown_repo: acme/nope");
    const saved = await saveHandoff(src(), one(s));
    const wrong = { ...saved, repos: [{ ...saved.repos[0]!, repo: "acme/nope" }] };
    expect(await code(receiveHandoff(dst(), one(t), toReceive(wrong)))).toBe("handoff_unknown_repo: acme/nope");
  });

  it("handoff_auth_failed: an https origin whose credential helper exits 1", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    const server = createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      sh(s, "remote", "set-url", "origin", `http://127.0.0.1:${port}/acme/widgets.git`);
      sh(s, "config", "credential.helper", "!f() { exit 1; }; f");
      writeFileSync(join(s, "x.txt"), "x");
      expect(await code(saveHandoff(src(), one(s)))).toMatch(/^handoff_auth_failed/);
    } finally {
      server.close();
    }
  });

  it("handoff_push_failed: an origin that cannot be reached", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    sh(s, "remote", "set-url", "origin", join(base, "no-such.git"));
    writeFileSync(join(s, "x.txt"), "x");
    expect(await code(saveHandoff(src(), one(s)))).toMatch(/^handoff_push_failed/);
  });

  it("handoff_push_rejected: the carrier name and the -2 name both exist at other commits; with only the first, -2 is used", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    const other = clone(origin, "other");
    writeFileSync(join(s, "x.txt"), "x");
    commitFile(other, "z.txt", "z\n");
    sh(other, "push", "origin", `HEAD:refs/heads/${CARRIER}`);
    const saved = await saveHandoff(src(), one(s));
    expect(saved.branch).toBe(`${CARRIER}-2`);
    expect(sh(origin, "rev-parse", `refs/heads/${CARRIER}`)).toBe(sh(other, "rev-parse", "HEAD"));
    expect(sh(origin, "rev-parse", `refs/heads/${CARRIER}-2`)).toBe(saved.repos[0]!.commit);

    const origin2 = makeRemote(base, "gadgets");
    const s2 = clone(origin2, "src2");
    const other2 = clone(origin2, "other2");
    writeFileSync(join(s2, "x.txt"), "x");
    commitFile(other2, "z.txt", "z\n");
    sh(other2, "push", "origin", `HEAD:refs/heads/${CARRIER}`, `HEAD:refs/heads/${CARRIER}-2`);
    const msg = await code(saveHandoff(src(), workspace({ "acme/gadgets": s2 })));
    expect(msg).toMatch(/^handoff_push_rejected/);
    expect(sh(origin2, "rev-parse", `refs/heads/${CARRIER}`)).toBe(sh(other2, "rev-parse", "HEAD"));
  });

  it("handoff_file_too_large lists the path (limit overridden for the test)", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    writeFileSync(join(s, "big.bin"), Buffer.alloc(200));
    writeFileSync(join(s, "small.txt"), "ok");
    const msg = await code(saveHandoff(src({ maxFileBytes: 100 }), one(s)));
    expect(msg).toBe("handoff_file_too_large: big.bin");
    expect(lsRemote(origin)).not.toContain("oasis/handoff");
    // The same file under the real limit goes over.
    expect((await saveHandoff(src(), one(s))).repos).toHaveLength(1);
  });

  it("a failure after a first repo was pushed names it and rolls nothing back", async () => {
    const o1 = makeRemote(base, "widgets");
    const o2 = makeRemote(base, "gadgets");
    const s1 = clone(o1, "src1");
    const s2 = clone(o2, "src2");
    writeFileSync(join(s1, "w.txt"), "w\n");
    writeFileSync(join(s2, "big.bin"), Buffer.alloc(200));
    const msg = await code(saveHandoff(src({ maxFileBytes: 100 }), workspace({ "acme/widgets": s1, "acme/gadgets": s2 })));
    expect(msg).toBe(`handoff_file_too_large: big.bin (already pushed as ${CARRIER}: acme/widgets)`);
    expect(lsRemote(o1)).toContain(`refs/heads/${CARRIER}`);
  });

  it("uses Oasis as the author when git has no identity", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    sh(s, "config", "user.useConfigOnly", "true");
    writeFileSync(join(s, "x.txt"), "x");
    const saved: Record<string, string | undefined> = {};
    for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    try {
      const r = (await saveHandoff(src(), one(s))).repos[0]!;
      expect(sh(origin, "log", "-1", "--format=%an <%ae> | %cn <%ce>", r.commit)).toBe("Oasis <oasis@studio.local> | Oasis <oasis@studio.local>");
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    }
  });
});

describe("handoff.receive", () => {
  async function saved(over: { edit?: boolean } = {}) {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    sh(s, "checkout", "-b", "feat/x");
    commitFile(s, "a.txt", "one\n");
    if (over.edit !== false) writeFileSync(join(s, "a.txt"), "one\nsource edit\n");
    const t = clone(origin, "dst");
    return { origin, s, t, saved: await saveHandoff(src(), one(s)) };
  }

  it("item 11: a dirty target returns received:false with the counts and changes nothing", async () => {
    const { origin, t, saved: sv } = await saved();
    writeFileSync(join(t, "README.md"), "# mine\n");
    writeFileSync(join(t, "mine.txt"), "m\n");
    writeFileSync(join(t, "mine2.txt"), "m\n");
    const before = frozen(t);
    const r = await receiveHandoff(dst(), one(t), toReceive(sv));
    expect(r).toEqual({ received: false, dirty: [{ repo: "acme/widgets", branch: "main", changed: 1, untracked: 2 }] });
    expect(frozen(t)).toEqual(before);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`); // the carrier stays for a retry
  });

  it("item 11: with save_local the work is on a local branch and in a stash, then the handover lands", async () => {
    const { origin, t, saved: sv } = await saved();
    writeFileSync(join(t, "README.md"), "# mine\n");
    writeFileSync(join(t, "mine.txt"), "m\n");
    writeFileSync(join(t, ".git/info/exclude"), "ign.txt\n");
    writeFileSync(join(t, "ign.txt"), "i\n");
    const r = received(await receiveHandoff(dst(), one(t), toReceive(sv, { save_local: true })));
    const rep = r.repos[0]!;
    expect(rep.branch).toBe("feat/x");
    expect(rep.saved_branch).toBe("oasis/saved/app-20261204-101500Z");
    expect(rep.stash).toBe(sh(t, "rev-parse", "refs/stash"));
    expect(sh(t, "show", `${rep.saved_branch}:README.md`)).toBe("# mine");
    expect(sh(t, "show", `${rep.saved_branch}:mine.txt`)).toBe("m");
    expect(sh(t, "rev-parse", `${rep.saved_branch}^`)).toBe(sh(t, "rev-parse", "main"));
    expect(sh(t, "stash", "list")).toContain("oasis: saved as oasis/saved/app-20261204-101500Z");
    expect(sh(t, "show", "--name-only", "--format=", "refs/stash^3")).toBe("mine.txt");
    expect(existsSync(join(t, "mine.txt"))).toBe(false);
    expect(existsSync(join(t, "ign.txt"))).toBe(true); // ignored files stay
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("feat/x");
    expect(st(t)).toBe(" M a.txt");
    expect(readFileSync(join(t, "a.txt"), "utf8")).toBe("one\nsource edit\n");
    // The saved branch is local only.
    expect(lsRemote(origin)).not.toContain("oasis/saved");
    expect(lsRemote(origin)).not.toContain("oasis/handoff");
  });

  it("handoff_branch_exists: the target's branch is at another commit (diverged); nothing changes", async () => {
    const { origin, t, saved: sv } = await saved();
    sh(t, "checkout", "-b", "feat/x");
    commitFile(t, "t-only.txt", "t\n");
    sh(t, "checkout", "main");
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_branch_exists: acme\/widgets/);
    expect(frozen(t)).toEqual(before);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });

  it("handoff_branch_exists: the target's branch is ahead of the source's base", async () => {
    const { t, saved: sv } = await saved();
    sh(t, "fetch", "origin");
    sh(t, "checkout", "-b", "feat/x", sv.repos[0]!.base!);
    commitFile(t, "ahead.txt", "a\n");
    sh(t, "checkout", "main");
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_branch_exists/);
  });

  it("the target's branch is at the same commit: it works", async () => {
    const { t, saved: sv } = await saved();
    sh(t, "fetch", "origin");
    sh(t, "branch", "feat/x", sv.repos[0]!.base!);
    received(await receiveHandoff(dst(), one(t), toReceive(sv)));
    expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("feat/x");
    expect(st(t)).toBe(" M a.txt");
  });

  it("the target's branch is behind the source's base: it fast-forwards, checked out or not", async () => {
    for (const checkedOut of [false, true]) {
      rmSync(base, { recursive: true, force: true });
      base = tmp("oasis-handoff-");
      data = join(base, "data");
      const origin = makeRemote(base, "widgets");
      const s = clone(origin, "src");
      sh(s, "checkout", "-b", "feat/x");
      const t = clone(origin, "dst");
      sh(t, "branch", "feat/x"); // at main
      if (checkedOut) sh(t, "checkout", "feat/x");
      commitFile(s, "c1.txt", "1\n");
      commitFile(s, "c2.txt", "2\n");
      writeFileSync(join(s, "w.txt"), "w\n");
      const sv = await saveHandoff(src(), one(s));
      received(await receiveHandoff(dst(), one(t), toReceive(sv)));
      expect(sh(t, "rev-parse", "feat/x")).toBe(sh(s, "rev-parse", "HEAD"));
      expect(sh(t, "symbolic-ref", "--short", "HEAD")).toBe("feat/x");
      expect(st(t)).toBe("?? w.txt");
    }
  });

  it("handoff_fetch_failed: the target has no origin", async () => {
    const { origin, t, saved: sv } = await saved();
    sh(t, "remote", "remove", "origin");
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_fetch_failed: acme\/widgets/);
    expect(frozen(t)).toEqual(before);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });

  it("handoff_commit_mismatch: the carrier moved on origin between save and receive", async () => {
    const { origin, t, saved: sv } = await saved();
    const other = clone(origin, "other");
    commitFile(other, "z.txt", "z\n");
    sh(other, "push", "--force", "origin", `HEAD:refs/heads/${CARRIER}`);
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_commit_mismatch/);
    expect(frozen(t)).toEqual(before);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });

  it("handoff_fetch_failed: the carrier branch is gone from origin", async () => {
    const { origin, t, saved: sv } = await saved();
    sh(origin, "branch", "-D", CARRIER);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_fetch_failed/);
  });

  it("a multi-repo receive checks every repo before it changes any", async () => {
    const o1 = makeRemote(base, "widgets");
    const o2 = makeRemote(base, "gadgets");
    const s1 = clone(o1, "src1");
    const s2 = clone(o2, "src2");
    const t1 = clone(o1, "dst1");
    const t2 = clone(o2, "dst2");
    writeFileSync(join(s1, "w.txt"), "w\n");
    writeFileSync(join(s2, "g.txt"), "g\n");
    const sv = await saveHandoff(src(), workspace({ "acme/widgets": s1, "acme/gadgets": s2 }));
    sh(o2, "branch", "-D", CARRIER); // the second repo's carrier is gone
    const b1 = frozen(t1);
    expect(await code(receiveHandoff(dst(), workspace({ "acme/widgets": t1, "acme/gadgets": t2 }), toReceive(sv)))).toMatch(/^handoff_fetch_failed: acme\/gadgets/);
    expect(frozen(t1)).toEqual(b1);
    expect(lsRemote(o1)).toContain(`refs/heads/${CARRIER}`);
  });

  it("handoff_checkout_failed: a branch name git would refuse never reaches git branch", async () => {
    const { t, saved: sv } = await saved();
    const before = frozen(t);
    for (const name of ["bad..name", "with space", "-dash"]) {
      const bad = { ...sv, repos: [{ ...sv.repos[0]!, source_branch: name }] };
      expect(await code(receiveHandoff(dst(), one(t), toReceive(bad)))).toBe(`handoff_checkout_failed: acme/widgets: ${name} is not a branch name`);
    }
    expect(frozen(t)).toEqual(before);
  });

  it("handoff_run_active: a run on the target stops the receive before anything changes", async () => {
    const { origin, t, saved: sv } = await saved();
    const before = frozen(t);
    const asked: string[] = [];
    expect(await code(receiveHandoff(dst({ runActive: (w) => (asked.push(w), true) }), one(t), toReceive(sv)))).toMatch(/^handoff_run_active/);
    expect(asked).toEqual(["app"]);
    expect(frozen(t)).toEqual(before);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });

  it("handoff_checkout_failed: a file the target ignores is in the handover; it is never overwritten", async () => {
    const { origin, s, t } = await saved({ edit: false });
    writeFileSync(join(s, ".env"), "SOURCE=1\n"); // not ignored on the source, so the snapshot has it
    const sv = await saveHandoff(src(), one(s));
    expect(sh(origin, "ls-tree", "-r", "--name-only", sv.repos[0]!.commit).split("\n")).toContain(".env");
    writeFileSync(join(t, ".git/info/exclude"), ".env\n");
    writeFileSync(join(t, ".env"), "TARGET=secret\n");
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toBe("handoff_checkout_failed: acme/widgets: ignored here, in the handover: .env");
    expect(readFileSync(join(t, ".env"), "utf8")).toBe("TARGET=secret\n");
    expect(frozen(t)).toEqual(before);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });

  it("handoff_checkout_failed: ignored file in the base tree (deleted before save) is never overwritten", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    const t = clone(origin, "dst");
    sh(s, "checkout", "-b", "feat/x");
    commitFile(s, "secret.env", "SOURCE=1\n");
    sh(s, "rm", "-q", "secret.env");
    const sv = await saveHandoff(src(), one(s));
    expect(sh(origin, "ls-tree", "-r", "--name-only", sv.repos[0]!.commit).split("\n")).not.toContain("secret.env");
    expect(sh(origin, "ls-tree", "-r", "--name-only", sv.repos[0]!.base!).split("\n")).toContain("secret.env");
    writeFileSync(join(t, ".git/info/exclude"), "secret.env\n");
    writeFileSync(join(t, "secret.env"), "TARGET=secret\n");
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toBe("handoff_checkout_failed: acme/widgets: ignored here, in the handover: secret.env");
    expect(readFileSync(join(t, "secret.env"), "utf8")).toBe("TARGET=secret\n");
    expect(frozen(t)).toEqual(before);
  });

  it("handoff_checkout_failed: file/folder clash in either direction is refused", async () => {
    // 1. Carrier has file `build`, target has ignored `build/precious`.
    const { s, t } = await saved({ edit: false });
    writeFileSync(join(s, "build"), "file\n");
    const sv1 = await saveHandoff(src(), one(s));
    writeFileSync(join(t, ".git/info/exclude"), "precious\n");
    mkdirSync(join(t, "build"));
    writeFileSync(join(t, "build/precious"), "TARGET=precious\n");
    const before1 = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv1)))).toBe("handoff_checkout_failed: acme/widgets: ignored here, in the handover: build");
    expect(readFileSync(join(t, "build/precious"), "utf8")).toBe("TARGET=precious\n");
    expect(frozen(t)).toEqual(before1);

    // 2. Carrier has `build/a`, target has ignored file `build`.
    const origin2 = makeRemote(base, "gadgets");
    const s2 = clone(origin2, "src2");
    const t2 = clone(origin2, "dst2");
    sh(s2, "checkout", "-b", "feat/x");
    mkdirSync(join(s2, "build"));
    writeFileSync(join(s2, "build/a"), "a\n");
    const sv2 = await saveHandoff(src(), workspace({ "acme/gadgets": s2 }));
    writeFileSync(join(t2, ".git/info/exclude"), "build\n");
    writeFileSync(join(t2, "build"), "TARGET=file\n");
    const before2 = frozen(t2);
    expect(await code(receiveHandoff(dst(), workspace({ "acme/gadgets": t2 }), toReceive(sv2)))).toBe("handoff_checkout_failed: acme/gadgets: ignored here, in the handover: build/a");
    expect(readFileSync(join(t2, "build"), "utf8")).toBe("TARGET=file\n");
    expect(frozen(t2)).toEqual(before2);
  });

  it("handoff_checkout_failed: case-insensitive clash when core.ignorecase is true", async () => {
    const { s, t } = await saved({ edit: false });
    writeFileSync(join(s, "Secret.env"), "SOURCE=1\n");
    const sv = await saveHandoff(src(), one(s));
    sh(t, "config", "core.ignorecase", "true");
    writeFileSync(join(t, ".git/info/exclude"), "secret.env\n");
    writeFileSync(join(t, "secret.env"), "TARGET=secret\n");
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toBe("handoff_checkout_failed: acme/widgets: ignored here, in the handover: Secret.env");
    expect(readFileSync(join(t, "secret.env"), "utf8")).toBe("TARGET=secret\n");
    expect(frozen(t)).toEqual(before);
  });

  it("handoff_checkout_failed: NFD tree path clashes with NFC ignored file on target", async () => {
    const { s, t } = await saved({ edit: false });
    const nfd = "e\u0301.env";
    const nfc = "\u00e9.env";
    sh(s, "config", "core.precomposeunicode", "false");
    writeFileSync(join(s, nfd), "SOURCE=1\n");
    const sv = await saveHandoff(src(), one(s));
    expect(sh(s, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", sv.repos[0]!.commit).split("\n")).toContain(nfd);
    sh(t, "config", "core.precomposeunicode", "true");
    writeFileSync(join(t, ".git/info/exclude"), `${nfc}\n`);
    writeFileSync(join(t, nfc), "TARGET=secret\n");
    const before = frozen(t);
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_checkout_failed: acme\/widgets: ignored here, in the handover: /);
    expect(readFileSync(join(t, nfc), "utf8")).toBe("TARGET=secret\n");
    expect(frozen(t)).toEqual(before);
  });

  it("scale: ls-files -o -i is always scoped with -- to tree paths", async () => {
    const { s, t } = await saved();
    const sv = await saveHandoff(src(), one(s));
    writeFileSync(join(t, ".git/info/exclude"), "*.log\n");
    mkdirSync(join(t, "outside/nested"), { recursive: true });
    writeFileSync(join(t, "outside/a.log"), "ignored\n");
    writeFileSync(join(t, "outside/nested/b.log"), "ignored\n");

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = join(base, "bin");
    const logFile = join(base, "git-ls-files.log");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = "ls-files" ]; then\n  printf '%s\\0' "$@"\n  printf '\\0'\nfi >> "${logFile}"\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);

    const origPath = process.env.PATH ?? "";
    process.env.PATH = `${bin}:${origPath}`;
    try {
      const r = received(await receiveHandoff(dst(), one(t), toReceive(sv)));
      expect(r.repos[0]!.branch).toBe("feat/x");
      expect(st(t)).toBe(" M a.txt");
    } finally {
      process.env.PATH = origPath;
    }

    const calls = readFileSync(logFile, "utf8")
      .split("\0\0")
      .filter((c) => c.length > 0)
      .map((c) => c.split("\0").filter((a) => a.length > 0))
      .filter((argv) => argv.includes("-o") && argv.includes("-i"));
    expect(calls.length).toBeGreaterThan(0);
    const treePaths = new Set(["README.md", "a.txt"]);
    for (const argv of calls) {
      const sep = argv.indexOf("--");
      expect(sep).toBeGreaterThan(-1);
      const specs = argv.slice(sep + 1).map((p) => p.replace(/^:\([^)]*\)/, ""));
      expect(specs.length).toBeGreaterThan(0);
      for (const p of specs) expect(treePaths.has(p)).toBe(true);
    }
  });

  it("handoff_run_active: re-checks runActive after fetch before changing any repo", async () => {
    const { t, saved: sv } = await saved();
    const before = frozen(t);
    let calls = 0;
    expect(await code(receiveHandoff(dst({ runActive: () => ++calls > 1 }), one(t), toReceive(sv)))).toMatch(/^handoff_run_active/);
    expect(calls).toBe(2);
    expect(frozen(t)).toEqual(before);
  });

  it("handoff_checkout_failed: the target's branch is checked out in another worktree; nothing changes", async () => {
    const { origin, t, saved: sv } = await saved();
    const wt = join(base, "dst-wt");
    sh(t, "worktree", "add", "-q", "-b", "feat/x", wt, "main");
    const before = frozen(t);
    const wtHead = sh(wt, "rev-parse", "HEAD");
    expect(await code(receiveHandoff(dst(), one(t), toReceive(sv)))).toMatch(/^handoff_checkout_failed: acme\/widgets: feat\/x is checked out in .*dst-wt$/);
    expect(frozen(t)).toEqual(before);
    expect(sh(wt, "rev-parse", "HEAD")).toBe(wtHead);
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });

  it("a failure after a first repo was received names what was received and saved, and keeps the carrier", async () => {
    const o1 = makeRemote(base, "widgets");
    const o2 = makeRemote(base, "gadgets");
    const s1 = clone(o1, "src1");
    const s2 = clone(o2, "src2");
    const t1 = clone(o1, "dst1");
    const t2 = clone(o2, "dst2");
    writeFileSync(join(s1, "w.txt"), "w\n");
    writeFileSync(join(s2, "g.txt"), "g\n");
    const sv = await saveHandoff(src(), workspace({ "acme/widgets": s1, "acme/gadgets": s2 }));
    writeFileSync(join(t1, "mine1.txt"), "m\n");
    writeFileSync(join(t2, "mine2.txt"), "m\n");
    // The second repo breaks after every check passed and the first repo is on its branch.
    const hook = (repo: string) => {
      if (repo === "acme/gadgets") writeFileSync(join(t2, ".git", "index.lock"), "");
    };
    const msg = await code(receiveHandoff(dst({ beforeChange: hook }), workspace({ "acme/widgets": t1, "acme/gadgets": t2 }), toReceive(sv, { save_local: true })));
    const saved1 = "oasis/saved/app-20261204-101500Z";
    expect(msg).toMatch(/^handoff_checkout_failed: \(received: acme\/widgets on main; saved: .*; carrier kept\) acme\/gadgets: /);
    expect(msg).toContain("received: acme/widgets on main;");
    expect(msg).toContain(`saved: acme/widgets as ${saved1} stash ${sh(t1, "rev-parse", "refs/stash")}, acme/gadgets as ${saved1} stash ${sh(t2, "rev-parse", "refs/stash")}`);
    expect(lsRemote(o1)).toContain(`refs/heads/${CARRIER}`);
    expect(lsRemote(o2)).toContain(`refs/heads/${CARRIER}`);
    expect(st(t1)).toBe("?? w.txt");
  });

  it("item 12a: a failed carrier delete is not an error", async () => {
    const { origin, t, saved: sv } = await saved();
    sh(origin, "config", "receive.denyDeletes", "true");
    const r = received(await receiveHandoff(dst(), one(t), toReceive(sv)));
    expect(r.carrier_deleted).toBe(false);
    expect(r.repos[0]!.branch).toBe("feat/x");
    expect(st(t)).toBe(" M a.txt");
    expect(sh(t, "for-each-ref", "refs/remotes/origin/oasis")).toBe(""); // the tracking ref still goes
    expect(lsRemote(origin)).toContain(`refs/heads/${CARRIER}`);
  });
});

describe("workspace.status", () => {
  it("counts local git state per repo, no fetch", async () => {
    const origin = makeRemote(base, "widgets");
    const s = clone(origin, "src");
    sh(s, "checkout", "-b", "feat/x");
    commitFile(s, "a.txt", "a\n");
    commitFile(s, "b.txt", "b\n");
    sh(s, "push", "-u", "origin", "feat/x");
    commitFile(s, "c.txt", "c\n");
    writeFileSync(join(s, "a.txt"), "a2\n");
    writeFileSync(join(s, "b.txt"), "b2\n");
    sh(s, "add", "b.txt");
    writeFileSync(join(s, "u1.txt"), "u");
    mkdirSync(join(s, "d"));
    writeFileSync(join(s, "d/u2.txt"), "u");
    writeFileSync(join(s, ".gitignore"), "ign\n");
    writeFileSync(join(s, "ign"), "i");
    const fresh = join(base, "fresh");
    sh(base, "init", "-q", "-b", "main", fresh);
    const clock = fixedClock(NOW);
    const st = await readWorkspaceStatus(workspace({ "acme/widgets": s, "acme/fresh": fresh, "acme/missing": join(base, "missing") }), clock);
    expect(st.read_at).toBe(NOW);
    expect(st.workspace).toBe("app");
    expect(st.repos).toHaveLength(2); // a folder that is not a repo is left out
    expect(st.repos[0]).toEqual({
      repo: "acme/widgets", branch: "feat/x", detached: false, upstream: "origin/feat/x", ahead: 1, behind: 0, changed: 2, untracked: 3,
      head: sh(s, "rev-parse", "HEAD"),
    });
    expect(st.repos[1]).toEqual({ repo: "acme/fresh", branch: "main", detached: false, ahead: 0, behind: 0, changed: 0, untracked: 0 });
    sh(s, "checkout", "-q", "--detach");
    const d = (await readWorkspaceStatus(workspace({ "acme/widgets": s }), clock)).repos[0]!;
    expect(d).toMatchObject({ detached: true, head: sh(s, "rev-parse", "HEAD") });
    expect(d).not.toHaveProperty("branch");
    expect(d).not.toHaveProperty("upstream");
  });
});

describe("names", () => {
  it("stamps UTC as YYYYMMDD-HHMMSSZ", () => {
    expect(stamp(new Date("2026-01-02T03:04:05.678Z"))).toBe("20260102-030405Z");
  });
});
