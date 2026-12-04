// A handover between two daemons, over real WebSockets: one bare origin, two clones, the fake agent.
// Never GitHub: the origin is a local bare repo.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitFile, makeRemote, sh } from "../github/testkit.ts";
import { kit, type Client, type Kit } from "./testkit.ts";

let base: string;
let a: Kit;
let b: Kit;
let ca: Client;
let cb: Client;
let origin: string;
let cloneA: string;
let cloneB: string;

const frozen = (dir: string) => {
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
  };
};
const st = (dir: string) => execFileSync("git", ["status", "--porcelain=v1", "-uall"], { cwd: dir, encoding: "utf8" }).replace(/\n$/, "");

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "oasis-handoff-e2e-")));
  origin = makeRemote(base, "widgets");
  cloneA = join(base, "mac-a-clone");
  cloneB = join(base, "mac-b-clone");
  sh(base, "clone", origin, cloneA);
  sh(base, "clone", origin, cloneB);
  sh(cloneA, "checkout", "-b", "feat/x");
  commitFile(cloneA, "a.txt", "one\n");
  sh(cloneA, "push", "origin", "feat/x");

  a = await kit({ machine: { id: "mac-a", name: "Studio", model: "Mac", version: "0.0.0" } });
  b = await kit({ machine: { id: "mac-b", name: "Mini", model: "Mac", version: "0.0.0" } });
  ca = await a.client();
  cb = await b.client();
  for (const [c, folder] of [[ca, cloneA], [cb, cloneB]] as const) {
    await c.until(() => c.frames.find((f) => f.type === "snapshot"), "snapshot");
    const ack = await c.cmd("workspace.create", { name: "app", source: { kind: "folder", path: folder } });
    expect(ack, JSON.stringify(ack)).toMatchObject({ ok: true });
  }
});
afterEach(async () => {
  await a.cleanup();
  await b.cleanup();
  rmSync(base, { recursive: true, force: true });
});

const settle = (k: Kit, c: Client, id: string, status: string) =>
  c.until(() => k.daemon.inbox.thread(id)?.status === status && !k.daemon.agents.isBusy(id), `thread ${status}`);

describe("handover end to end", () => {
  it("note, save, receive, new thread with its back link, source marked done; the source stays as it was", async () => {
    // A thread on the source, then work in its repo.
    const sent = await ca.cmd("inbox.send", { workspace: "app", agent: "claude-code", text: "Work on the widget" });
    expect(sent.ok).toBe(true);
    const srcThread = sent.result!.thread.id as string;
    await settle(a, ca, srcThread, "replied");
    commitFile(cloneA, "local.txt", "unpushed\n");
    writeFileSync(join(cloneA, "a.txt"), "one\ntwo\n");
    writeFileSync(join(cloneA, "new.txt"), "new\n");
    writeFileSync(join(cloneA, ".gitignore"), ".env\n");
    writeFileSync(join(cloneA, ".env"), "SECRET=1\n");

    // The note: the daemon's fixed text, the same session resumes.
    const session = a.daemon.inbox.thread(srcThread)!.session;
    const note = await ca.cmd("inbox.handoff_note", { thread: srcThread, to: "Mini" });
    expect(note.ok).toBe(true);
    await settle(a, ca, srcThread, "replied");
    const msgs = a.daemon.inbox.messages(srcThread);
    expect(msgs.filter((m) => m.sender === "owner").at(-1)!.body).toBe(
      "Write a handoff note for Mini. The work moves to that Mac on a git branch. Do not change files. Reply with three short sections: Done, Open, Next steps.",
    );
    expect(msgs.at(-1)!.sender).toBe("agent");
    expect(a.daemon.inbox.runsOf(srcThread).at(-1)!.vendor_session).toBe(session);
    const noteBody = msgs.at(-1)!.body;

    // Save on the source.
    const before = frozen(cloneA);
    const save = await ca.cmd("handoff.save", { workspace: "app" });
    expect(save.ok, save.error).toBe(true);
    const handoff = save.result!.handoff;
    expect(handoff).toMatchObject({ workspace: "app", skipped: [] });
    expect(handoff.branch).toMatch(/^oasis\/handoff\/app-\d{8}-\d{6}Z$/);
    expect(handoff.repos).toHaveLength(1);
    expect(handoff.repos[0]).toMatchObject({ kind: "snapshot", source_branch: "feat/x", base: sh(cloneA, "rev-parse", "HEAD") });
    expect(frozen(cloneA)).toEqual(before); // item 9
    expect(sh(origin, "ls-tree", "-r", "--name-only", handoff.repos[0].commit)).not.toContain(".env");

    // Receive on the target, repo ids as the target knows them.
    const recv = await cb.cmd("handoff.receive", { workspace: "app", branch: handoff.branch, repos: handoff.repos });
    expect(recv.ok, recv.error).toBe(true);
    expect(recv.result).toMatchObject({ received: true, carrier_deleted: true, repos: [{ repo: handoff.repos[0].repo, branch: "feat/x", commit: handoff.repos[0].commit }] });
    expect(sh(cloneB, "symbolic-ref", "--short", "HEAD")).toBe("feat/x");
    expect(st(cloneB)).toBe(st(cloneA)); // item 12: same changes
    expect(st(cloneB)).toBe(" M a.txt\n?? .gitignore\n?? new.txt");
    expect(sh(origin, "branch", "--list", "oasis/*")).toBe("");

    // The receive pushed a fresh workspace_status to the target's clients.
    const pushed = cb.state("workspace_status", "app").at(-1)!.value;
    expect(pushed.repos[0]).toMatchObject({ branch: "feat/x", detached: false, changed: 1, untracked: 2, ahead: 0, behind: 0 });

    // The new thread on the target, then the source thread is closed with a pointer.
    const text = `Handed over from Studio. Branch \`feat/x\` is checked out in: ${handoff.repos[0].repo}.\n\n${noteBody}`;
    const made = await cb.cmd("inbox.send", { workspace: "app", agent: "claude-code", text, handoff_from: { machine: "mac-a", thread: srcThread } });
    expect(made.ok).toBe(true);
    const dstThread = made.result!.thread.id as string;
    expect(made.result!.thread.handoff_from).toEqual({ machine: "mac-a", thread: srcThread });
    await settle(b, cb, dstThread, "replied");
    expect(b.daemon.inbox.view(dstThread).handoff_from).toEqual({ machine: "mac-a", thread: srcThread });

    const over = await ca.cmd("inbox.handed_over", { thread: srcThread, to: { machine: "mac-b", thread: dstThread } });
    expect(over.ok).toBe(true);
    expect(over.result!.thread).toMatchObject({ done: true, handoff_to: { machine: "mac-b", thread: dstThread } });
    expect(ca.state("thread", srcThread).at(-1)!.value).toMatchObject({ done: true, handoff_to: { machine: "mac-b", thread: dstThread } });
    // Reopen still works, and keeps the pointer.
    expect((await ca.cmd("inbox.reopen", { thread: srcThread })).result!.thread).toMatchObject({ done: false, handoff_to: { machine: "mac-b", thread: dstThread } });
  });

  it("workspace.status is a read: workspace_status with the Mac's local git state", async () => {
    writeFileSync(join(cloneA, "u.txt"), "u\n");
    const r = await ca.cmd("workspace.status", { workspace: "app" });
    expect(r.ok).toBe(true);
    const v = ca.state("workspace_status", "app").at(-1)!.value;
    expect(v.workspace).toBe("app");
    expect(v.repos[0]).toMatchObject({ branch: "feat/x", detached: false, changed: 0, untracked: 1, ahead: 0, behind: 0 });
    expect(typeof v.read_at).toBe("string");
    expect(await ca.cmd("workspace.status", { workspace: "nope" })).toMatchObject({ ok: false, error: "unknown_workspace: nope" });
  });

  it("item 11 over the wire: a dirty target answers received:false, then save_local lands it", async () => {
    writeFileSync(join(cloneA, "a.txt"), "one\nsource\n");
    const handoff = (await ca.cmd("handoff.save", { workspace: "app" })).result!.handoff;
    writeFileSync(join(cloneB, "README.md"), "# target edit\n");
    const first = await cb.cmd("handoff.receive", { workspace: "app", branch: handoff.branch, repos: handoff.repos });
    expect(first).toMatchObject({ ok: true, result: { received: false, dirty: [{ repo: handoff.repos[0].repo, branch: "main", changed: 1, untracked: 0 }] } });
    expect(sh(cloneB, "symbolic-ref", "--short", "HEAD")).toBe("main");
    const again = await cb.cmd("handoff.receive", { workspace: "app", branch: handoff.branch, repos: handoff.repos, save_local: true });
    expect(again.result).toMatchObject({ received: true, carrier_deleted: true });
    expect(again.result!.repos[0].saved_branch).toMatch(/^oasis\/saved\/app-/);
    expect(again.result!.repos[0].stash).toMatch(/^[0-9a-f]{40}$/);
    expect(st(cloneB)).toBe(" M a.txt");
  });

  it("errors come back as the code: handoff_run_active, handoff_nothing, unknown_workspace, handoff_unknown_repo", async () => {
    expect(await ca.cmd("handoff.save", { workspace: "nope" })).toMatchObject({ ok: false, error: "unknown_workspace: nope" });
    expect(await ca.cmd("handoff.save", { workspace: "app" })).toMatchObject({ ok: false, error: "handoff_nothing" });
    writeFileSync(join(cloneA, "x.txt"), "x\n");
    expect(await ca.cmd("handoff.save", { workspace: "app", repos: ["acme/other"] })).toMatchObject({ ok: false, error: "handoff_unknown_repo: acme/other" });
    const sent = await ca.cmd("inbox.send", { workspace: "app", agent: "claude-code", text: "[fake:slow] hold on" });
    expect(sent.ok).toBe(true);
    await ca.until(() => a.daemon.inbox.hasActiveRun("app"), "an active run");
    expect(await ca.cmd("handoff.save", { workspace: "app" })).toMatchObject({ ok: false, error: expect.stringMatching(/^handoff_run_active/) });
    expect(sh(origin, "branch", "--list", "oasis/*")).toBe("");
    await ca.cmd("inbox.done", { thread: sent.result!.thread.id });
  });
});
