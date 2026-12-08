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

  it("checks env.set values: bad keys and non-string values fail, null passes", () => {
    const set = (values: unknown) => parseClientFrame({ type: "command", id: "e", cmd: "env.set", args: { workspace: "w", repo: "o/r", path: ".env", values } }).ok;
    expect(set({ A_1: "x", B: null, C: "" })).toBe(true);
    expect(set({ "DOT.KEY": "x" })).toBe(true);
    expect(set({ ".A": "x" })).toBe(false);
    expect(set({ "1A": "x" })).toBe(false);
    expect(set({ "A B": "x" })).toBe(false);
    expect(set({ A: 5 })).toBe(false);
    expect(set({ A: ["x"] })).toBe(false);
    expect(set("x")).toBe(false);
    expect(parseClientFrame({ type: "command", id: "e", cmd: "env.reveal", args: { workspace: "w", repo: "o/r" } }).ok).toBe(false);
  });

  it("checks env.set content: exactly one of values and content", () => {
    const set = (args: object) => parseClientFrame({ type: "command", id: "e", cmd: "env.set", args: { workspace: "w", repo: "o/r", path: ".env", ...args } }).ok;
    expect(set({ content: "A=1\n" })).toBe(true);
    expect(set({ content: "" })).toBe(true);
    expect(set({ content: 5 })).toBe(false);
    expect(set({ content: "A=1", values: { A: "1" } })).toBe(false);
    expect(set({})).toBe(false);
  });

  it("checks env.template keys", () => {
    const t = (args: unknown) => parseClientFrame({ type: "command", id: "e", cmd: "env.template", args }).ok;
    const base = { workspace: "w", repo: "o/r", path: ".env" };
    expect(t({ ...base, add: ["A"], remove: ["B_1"] })).toBe(true);
    expect(t(base)).toBe(true);
    expect(t({ ...base, add: ["1A"] })).toBe(false);
    expect(t({ ...base, remove: "A" })).toBe(false);
    expect(t({ ...base, add: [5] })).toBe(false);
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

  it("parses paired and bad_code", () => {
    const machine = { id: "mac-mini", model: "Mac mini", version: "0.1.0" };
    expect(parseServerFrame({ type: "paired", token: "t", machine }).ok).toBe(true);
    expect(parseServerFrame({ type: "paired", token: "t" }).ok).toBe(false);
    expect(parseServerFrame({ type: "error", code: "bad_code" }).ok).toBe(true);
  });
});

describe("workspace and github commands", () => {
  const frame = (cmd: string, args: unknown) => parseClientFrame({ type: "command", id: "1", cmd, args });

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

  it("workspace hosts, the empty source and keep_files", () => {
    expect(frame("workspace.create", { name: "w", source: { kind: "empty" }, hosts: { claude: true, agy: false } }).ok).toBe(true);
    expect(frame("workspace.create", { name: "w", source: { kind: "empty" }, hosts: { claude: "yes" } }).ok).toBe(false);
    expect(frame("workspace.update", { workspace: "w", hosts: { agy: true } }).ok).toBe(true);
    expect(frame("workspace.update", { workspace: "w", hosts: 1 }).ok).toBe(false);
    expect(frame("workspace.delete", { workspace: "w", keep_files: true }).ok).toBe(true);
    expect(frame("workspace.delete", { workspace: "w", keep_files: "x" }).ok).toBe(false);
  });

  it("the removed commands are unknown: inbox, handoff, blob, agent, open_app and terminal frames", () => {
    for (const cmd of ["inbox.threads", "inbox.send", "handoff.save", "handoff.receive", "blob.read", "blob.put", "agent.reply", "workspace.open_app"]) {
      expect(COMMAND_NAMES).not.toContain(cmd);
      expect(frame(cmd, {}).ok).toBe(false);
    }
    expect(parseClientFrame({ type: "terminal.open", id: "1", workspace: "w", cols: 80, rows: 24 }).ok).toBe(false);
  });
});

describe("workspace.status", () => {
  const frame = (cmd: string, args: unknown) => parseClientFrame({ type: "command", id: "1", cmd, args });

  it("takes a workspace", () => {
    expect(frame("workspace.status", { workspace: "w" }).ok).toBe(true);
    expect(frame("workspace.status", {}).ok).toBe(false);
  });
});
