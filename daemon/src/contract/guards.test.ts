import { describe, expect, it } from "vitest";
import { COMMAND_NAMES, parseClientFrame, parseServerFrame } from "./index.ts";

describe("frame guards", () => {
  it("parses hello and commands", () => {
    expect(parseClientFrame('{"type":"hello","token":"t","app_version":"0.1.0"}').ok).toBe(true);
    expect(parseClientFrame('{"type":"hello","app_version":"0.1.0"}').ok).toBe(true);
    expect(parseClientFrame('{"type":"hello","token":5,"app_version":"0.1.0"}').ok).toBe(false);
    const cmd = parseClientFrame({ type: "command", id: "u1", cmd: "pr.merge", args: { workspace: "w", repo: "me/app", number: 61, method: "squash" } });
    expect(cmd.ok).toBe(true);
    expect(parseClientFrame({ type: "command", id: "u1", cmd: "pr.merge", args: { workspace: "w", repo: "me/app", number: "61" } }).ok).toBe(false);
    expect(parseClientFrame({ type: "command", id: "u1", cmd: "nope", args: {} }).ok).toBe(false);
    expect(parseClientFrame("not json").ok).toBe(false);
  });

  it("parses server frames", () => {
    expect(parseServerFrame({ type: "ack", id: "u1", ok: true }).ok).toBe(true);
    expect(parseServerFrame({ type: "error", code: "unpaired" }).ok).toBe(true);
    expect(parseServerFrame({ type: "state", entity: "workspace", id: "w", value: null }).ok).toBe(true);
    for (const entity of ["tool", "worker_cli", "github_repos", "host_dir", "workspace_inspect"]) {
      expect(parseServerFrame({ type: "state", entity, id: "x", value: null }).ok).toBe(true);
    }
    expect(parseServerFrame({ type: "state", entity: "bogus", id: "1", value: 1 }).ok).toBe(false);
  });

  it("bounds terminal frames and never echoes input", () => {
    const ok = (f: object) => parseClientFrame(f).ok;
    expect(ok({ type: "terminal.open", id: "1", workspace: "w", cols: 80, rows: 24 })).toBe(true);
    for (const [cols, rows] of [[1, 24], [501, 24], [80, 0], [80, 301], [80.5, 24], ["80", 24], [NaN, 24]]) {
      expect(ok({ type: "terminal.open", id: "1", workspace: "w", cols, rows })).toBe(false);
      expect(ok({ type: "terminal.resize", terminal: "t", cols, rows })).toBe(false);
    }
    expect(ok({ type: "terminal.input", terminal: "t", data: Buffer.alloc(64 * 1024).toString("base64") })).toBe(true);
    expect(ok({ type: "terminal.input", terminal: "t", data: Buffer.alloc(64 * 1024 + 3).toString("base64") })).toBe(false);
    const bad = parseClientFrame({ type: "terminal.input", terminal: "t", data: "hunter2!" });
    expect(bad).toEqual({ ok: false, error: "invalid terminal.input frame" });
    expect(parseServerFrame({ type: "terminal.denied", id: "1", reason: "off", message: "m" }).ok).toBe(true);
    expect(parseServerFrame({ type: "terminal.exit", terminal: "t", reason: "nope" }).ok).toBe(false);
  });

  it("parses paired and bad_code", () => {
    const machine = { id: "mac-mini", model: "Mac mini", version: "0.1.0" };
    expect(parseServerFrame({ type: "paired", token: "t", machine }).ok).toBe(true);
    expect(parseServerFrame({ type: "paired", token: "t" }).ok).toBe(false);
    expect(parseServerFrame({ type: "error", code: "bad_code" }).ok).toBe(true);
  });
});

describe("workspace and github commands", () => {
  const frame = (cmd: string, args: unknown) => parseClientFrame({ type: "command", id: "1", cmd, args });

  it("inbox.threads takes an optional workspace", () => {
    expect(frame("inbox.threads", { filter: "all" }).ok).toBe(true);
    expect(frame("inbox.threads", { workspace: "w", filter: "done", cursor: "a|b" }).ok).toBe(true);
    expect(frame("inbox.threads", { workspace: 5, filter: "all" }).ok).toBe(false);
    expect(frame("inbox.threads", { workspace: "w" }).ok).toBe(false);
    expect(frame("inbox.threads", { workspace: "w", filter: "bogus" }).ok).toBe(false);
  });

  it("validates workspace.create, update, inspect, github.repos, fs.browse, repo.attach_github", () => {
    expect(COMMAND_NAMES).toContain("github.repos");
    expect(COMMAND_NAMES).toContain("fs.browse");
    expect(COMMAND_NAMES).toContain("workspace.inspect");
    expect(COMMAND_NAMES).toContain("repo.attach_github");
    expect(frame("workspace.create", { name: "App", source: { kind: "new", repo: "me/app", private: false } }).ok).toBe(true);
    expect(frame("workspace.update", { workspace: "w", name: "Renamed", checks: { "me/app": null } }).ok).toBe(true);
    expect(frame("github.repos", { fresh: true }).ok).toBe(true);
    expect(frame("fs.browse", { path: "~/Projects" }).ok).toBe(true);
    expect(frame("fs.browse", {}).ok).toBe(true);
    expect(frame("workspace.inspect", { workspace: "w" }).ok).toBe(true);
    expect(frame("repo.attach_github", { workspace: "w", repo: "me/app", private: true, create: true }).ok).toBe(true);
    expect(frame("repo.fetch", { workspace: "w", repo: "me/app" }).ok).toBe(true);
    expect(frame("repo.pull", { workspace: "w", repo: "me/app" }).ok).toBe(true);
    expect(frame("repo.checkout", { workspace: "w", repo: "me/app", branch: "main" }).ok).toBe(true);
    expect(frame("repo.run_check", { workspace: "w", repo: "me/app" }).ok).toBe(true);
    expect(frame("pr.merge", { workspace: "w", repo: "me/app", number: 42, method: "squash", delete_branch: true }).ok).toBe(true);
    expect(frame("pr.close", { workspace: "w", repo: "me/app", number: 42 }).ok).toBe(true);
  });

  it("validates workspace.open_app: a workspace and a provider that has a desktop app", () => {
    expect(COMMAND_NAMES).toContain("workspace.open_app");
    for (const provider of ["claude-code", "codex", "antigravity"]) expect(frame("workspace.open_app", { workspace: "w", provider }).ok).toBe(true);
    expect(frame("workspace.open_app", { workspace: "w", provider: "kimi" }).ok).toBe(false);
    expect(frame("workspace.open_app", { workspace: "w" }).ok).toBe(false);
    expect(frame("workspace.open_app", { provider: "codex" }).ok).toBe(false);
  });
});

describe("handover commands", () => {
  const frame = (cmd: string, args: unknown) => parseClientFrame({ type: "command", id: "1", cmd, args });
  const sha = "a".repeat(40);
  const repo = { repo: "acme/app", commit: sha, base: "b".repeat(40), source_branch: "feat/x", kind: "snapshot" };

  it("workspace.status and handoff.save", () => {
    expect(frame("workspace.status", { workspace: "w" }).ok).toBe(true);
    expect(frame("workspace.status", {}).ok).toBe(false);
    expect(frame("handoff.save", { workspace: "w" }).ok).toBe(true);
    expect(frame("handoff.save", { workspace: "w", repos: ["acme/app"] }).ok).toBe(true);
    expect(frame("handoff.save", { workspace: "w", repos: [5] }).ok).toBe(false);
  });

  it("handoff.receive checks the branch, the commits and the kind", () => {
    const args = { workspace: "w", branch: "oasis/handoff/w-20261204-101500Z", repos: [repo] };
    expect(frame("handoff.receive", args).ok).toBe(true);
    expect(frame("handoff.receive", { ...args, save_local: true }).ok).toBe(true);
    expect(frame("handoff.receive", { ...args, repos: [{ repo: "acme/app", commit: sha, kind: "head" }] }).ok).toBe(true);
    expect(frame("handoff.receive", { ...args, branch: "main" }).ok).toBe(false);
    expect(frame("handoff.receive", { ...args, branch: "oasis/handoff/../x" }).ok).toBe(false);
    expect(frame("handoff.receive", { ...args, repos: [] }).ok).toBe(false);
    expect(frame("handoff.receive", { ...args, repos: [{ ...repo, commit: "nothex" }] }).ok).toBe(false);
    expect(frame("handoff.receive", { ...args, repos: [{ ...repo, kind: "other" }] }).ok).toBe(false);
    expect(frame("handoff.receive", { ...args, repos: [{ ...repo, source_branch: "-evil" }] }).ok).toBe(false);
  });

  it("inbox.handoff_note, inbox.handed_over and inbox.send handoff_from", () => {
    expect(frame("inbox.handoff_note", { thread: "t", to: "Mac mini" }).ok).toBe(true);
    expect(frame("inbox.handoff_note", { thread: "t", to: "" }).ok).toBe(false);
    expect(frame("inbox.handed_over", { thread: "t", to: { machine: "mini", thread: "n" } }).ok).toBe(true);
    expect(frame("inbox.handed_over", { thread: "t", to: { machine: "mini" } }).ok).toBe(false);
    expect(frame("inbox.send", { workspace: "w", agent: "claude-code", text: "hi", handoff_from: { machine: "studio", thread: "s" } }).ok).toBe(true);
    expect(frame("inbox.send", { workspace: "w", agent: "claude-code", text: "hi", handoff_from: { machine: "studio" } }).ok).toBe(false);
    expect(frame("inbox.send", { workspace: "w", agent: "claude-code", text: "hi" }).ok).toBe(true);
  });

  it("blob.put and attachment names: rejects over-limit and bad names", () => {
    const okData = Buffer.from("abc").toString("base64");
    expect(frame("blob.put", { name: "photo.png", data: okData }).ok).toBe(true);
    // Over 10 MiB raw limit.
    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64");
    expect(frame("blob.put", { name: "big.bin", data: tooBig }).ok).toBe(false);
    // Bad names: .., ., slash, backslash, empty.
    for (const bad of ["..", ".", " .. ", "a/b", "a\\b", ""]) {
      expect(frame("blob.put", { name: bad, data: okData }).ok).toBe(false);
      expect(frame("inbox.send", { workspace: "w", agent: "claude-code", text: "hi", attachments: [{ sha256: "a".repeat(64), name: bad }] }).ok).toBe(false);
      expect(frame("inbox.reply", { thread: "t", text: "hi", attachments: [{ sha256: "a".repeat(64), name: bad }] }).ok).toBe(false);
    }
  });
});
