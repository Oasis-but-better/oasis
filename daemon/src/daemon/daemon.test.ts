// End-to-end daemon socket tests: pairing, hello, workspace CRUD, github.repos, fs.browse, settings, keep-awake.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { commitFile, sh, tmp } from "../github/testkit.ts";
import { fixedClock } from "../core/clock.ts";
import { profilePolicy } from "../cli/power.ts";
import { createPairCode } from "../server/index.ts";
import { startDaemon, type Daemon } from "./daemon.ts";

type Frame = Record<string, unknown> & { type: string };

class Client {
  frames: Frame[] = [];
  ws: WebSocket;
  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on("message", (d, bin) => {
      if (!bin) this.frames.push(JSON.parse(d.toString()) as Frame);
    });
  }
  open() {
    return new Promise<this>((res, rej) => {
      this.ws.once("open", () => res(this));
      this.ws.once("error", rej);
    });
  }
  send(f: unknown) {
    this.ws.send(JSON.stringify(f));
  }
  async until(pred: () => boolean, what: string, ms = 10_000) {
    for (let waited = 0; !pred(); waited += 20) {
      if (waited > ms) throw new Error(`timeout waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  of(type: string) {
    return this.frames.filter((f) => f.type === type);
  }
  states(entity: string) {
    return this.of("state").filter((f) => f.entity === entity);
  }
  async cmd(cmd: string, args: unknown): Promise<Frame> {
    const id = `${cmd}-${Math.random().toString(36).slice(2)}`;
    this.send({ type: "command", id, cmd, args });
    await this.until(() => this.of("ack").some((a) => a.id === id), `ack of ${cmd}`);
    return this.of("ack").find((a) => a.id === id) as Frame;
  }
}

let base: string;
let repo: string;
let daemon: Daemon;
let client: Client;

async function boot(extra: Partial<Parameters<typeof startDaemon>[0]> = {}): Promise<void> {
  daemon = await startDaemon({
    dataDir: join(base, "data"),
    workspacesRoot: join(base, "Workspaces"),
    userHome: base,
    machine: { id: "mac-test", name: "mac-test", model: "Mac", version: "0.0.0" },
    port: 0,
    ...extra,
  });
  const { code } = createPairCode(daemon.store);
  const pairing = await new Client(daemon.port).open();
  pairing.send({ type: "pair", code, device: "test phone" });
  await pairing.until(() => pairing.of("paired").length > 0, "paired");
  const token = pairing.of("paired")[0]!.token as string;
  pairing.ws.close();
  client = await new Client(daemon.port).open();
  client.send({ type: "hello", token, app_version: "0.0.0" });
  await client.until(() => client.of("snapshot").length > 0, "snapshot");
}

beforeEach(async () => {
  base = tmp("oasis-daemon-e2e-");
  repo = join(base, "pebble-repo");
  mkdirSync(repo);
  sh(repo, "init", "-b", "main");
  commitFile(repo, "README.md", "hi\n");
  await boot();
});
afterEach(async () => {
  client?.ws.terminate();
  await daemon?.close();
  rmSync(base, { recursive: true, force: true });
});

describe("workspace & host browsing e2e", () => {
  it("snapshot exposes workspace_root and workspace.create + inspect + rename + browse work", async () => {
    const snap = client.of("snapshot")[0] as unknown as { machine: { workspace_root: string } };
    expect(snap.machine.workspace_root).toBe(join(base, "Workspaces"));

    const created = await client.cmd("workspace.create", { name: "Pebble", source: { kind: "folder", path: repo } });
    expect(created).toMatchObject({ ok: true, result: { workspace: "pebble" } });

    expect(await client.cmd("workspace.update", { workspace: "pebble", name: "Pebble App" })).toMatchObject({ ok: true });
    expect(daemon.store.get<{ name: string }>("workspaces", "pebble")?.name).toBe("Pebble App");

    expect(await client.cmd("workspace.inspect", { workspace: "pebble" })).toMatchObject({ ok: true });
    await client.until(() => client.states("workspace_inspect").length > 0, "workspace_inspect");
    expect(client.states("workspace_inspect")[0]!.value).toMatchObject({ workspace: "pebble", managed: false });

    expect(await client.cmd("fs.browse", { path: base })).toMatchObject({ ok: true });
    await client.until(() => client.states("host_dir").length > 0, "host_dir");
    const hostDir = client.states("host_dir")[0]!.value as { entries: { name: string; is_repo: boolean }[] };
    expect(hostDir.entries).toContainEqual(expect.objectContaining({ name: "pebble-repo", is_repo: true }));

    // An external folder is never removed from disk, so its local work does not block delete.
    expect(await client.cmd("workspace.delete", { workspace: "pebble" })).toMatchObject({ ok: true, result: { deleted: true } });
    expect(existsSync(repo)).toBe(true);
  });

  it("github.repos lists owner, collaborator, and org repos (public and private)", async () => {
    client.ws.terminate();
    await daemon.close();
    await boot({
      gh: async (args) => {
        if (args[0] === "api" && args[1] === "--paginate") {
          return {
            stdout: [
              JSON.stringify({ id: "octo/private-app", name: "private-app", owner: "octo", private: true, description: "Secret", default_branch: "main", updated_at: "2026-11-20T00:00:00Z", owner_type: "User" }),
              JSON.stringify({ id: "friend/collab-lib", name: "collab-lib", owner: "friend", private: false, description: "", default_branch: "main", updated_at: "2026-11-19T00:00:00Z", owner_type: "User" }),
            ].join("\n"),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(await client.cmd("github.repos", { fresh: true })).toMatchObject({ ok: true });
    await client.until(() => client.states("github_repos").length > 0, "github_repos");
    const page = client.states("github_repos")[0]!.value as { repos: { id: string; private: boolean }[] };
    expect(page.repos).toEqual([
      expect.objectContaining({ id: "octo/private-app", private: true }),
      expect.objectContaining({ id: "friend/collab-lib", private: false }),
    ]);
  });

  it("refresh skips repeats inside debounce", async () => {
    expect(await client.cmd("refresh", { what: ["tools"] })).toMatchObject({ ok: true, result: { refreshed: ["tools"], skipped: [] } });
    expect(await client.cmd("refresh", { what: ["tools"] })).toMatchObject({ ok: true, result: { refreshed: [], skipped: ["tools"] } });
    expect(await client.cmd("refresh", { what: ["nope"] })).toMatchObject({ ok: false });
  });

  it("settings.update worker_homes only allows claude-code", async () => {
    expect(await client.cmd("settings.update", { worker_homes: { "claude-code": "~/.claude-work" } })).toMatchObject({ ok: true });
    expect(await client.cmd("settings.update", { worker_homes: { antigravity: "~/.agy" } })).toMatchObject({ ok: false, error: expect.stringContaining("no config folder") });
  });

  it("keep awake: snapshot state, settings.update always holds caffeinate, off kills it, exit kills it", async () => {
    const spawned: { args: string[]; killed: boolean }[] = [];
    client.ws.terminate();
    await daemon.close();
    await boot({ awakeSpawner: (args) => { const r = { args, killed: false }; spawned.push(r); return { kill: () => void (r.killed = true), onExit: () => undefined }; } });
    expect(client.of("snapshot")[0]!.keep_awake).toMatchObject({ held: false, reason: "Off" });
    expect((client.of("snapshot")[0]!.settings as Record<string, unknown>).keep_awake).toBe("off");
    expect(spawned).toHaveLength(0);
    expect(await client.cmd("settings.update", { keep_awake: "always", keep_awake_on_battery: true })).toMatchObject({ ok: true });
    await client.until(() => spawned.length === 1, "held");
    expect(await client.cmd("settings.update", { keep_awake: "timed" })).toMatchObject({ ok: false, error: expect.stringContaining("keep_awake_minutes") });
    expect(await client.cmd("settings.update", { keep_awake: "timed", keep_awake_minutes: 60 })).toMatchObject({ ok: true });
    await client.until(() => client.states("keep_awake").some((f) => (f.value as { until?: string }).until !== undefined), "timed");
    expect(spawned).toHaveLength(1);
    expect(await client.cmd("settings.update", { keep_awake: "off" })).toMatchObject({ ok: true });
    await client.until(() => spawned[0]!.killed, "killed");
    expect(await client.cmd("settings.update", { keep_awake: "always" })).toMatchObject({ ok: true });
    await client.until(() => spawned.length === 2, "respawn");
    client.ws.terminate();
    await daemon.close();
    expect(spawned[1]!.killed).toBe(true);
    await boot();
  });

  it("keep awake follows power.json, not the setting, when the policy exists", async () => {
    const spawned: { killed: boolean }[] = [];
    const awakeSpawner = () => { const r = { killed: false }; spawned.push(r); return { kill: () => void (r.killed = true), onExit: () => undefined }; };
    client.ws.terminate();
    await daemon.close();
    mkdirSync(join(base, ".oasis"), { recursive: true });
    // laptop profile: lid-open "sleep" on power, so no hold even if the setting says always
    writeFileSync(join(base, ".oasis", "power.json"), JSON.stringify(profilePolicy("laptop")));
    await boot({ awakeSpawner });
    expect(await client.cmd("settings.update", { keep_awake: "always" })).toMatchObject({ ok: true });
    expect(client.of("snapshot")[0]!.keep_awake).toMatchObject({ held: false });
    expect(spawned).toHaveLength(0);
    client.ws.terminate();
    await daemon.close();
    // server profile: lid-open awake on power, so held although the setting is off
    writeFileSync(join(base, ".oasis", "power.json"), JSON.stringify(profilePolicy("server")));
    await boot({ awakeSpawner });
    await client.until(() => spawned.length === 1, "held by policy");
    expect(await client.cmd("settings.update", { keep_awake: "off" })).toMatchObject({ ok: true });
    expect(spawned[0]!.killed).toBe(false);
    client.ws.terminate();
    await daemon.close();
    rmSync(join(base, ".oasis"), { recursive: true, force: true });
    await boot();
  });
});

describe("workspace host status", () => {
  it("rides on workspaces and machine host_status in snapshot and state frames; settings.update toggles serving", async () => {
    let running = false;
    const calls: string[] = [];
    await client.ws.close();
    await daemon.close();
    await boot({
      hosts: {
        setServing: async (which, on) => void calls.push(`serving ${which}=${on}`),
        syncWorkspace: async (w, s) => void calls.push(`sync ${w.id} ${s.claude} ${s.agy}`),
        removeWorkspace: async (w) => void calls.push(`remove ${w.id}`),
        openSession: async (w, harness) => ({ url: "https://claude.ai/code?environment=env_1", harness, folder: w.folder }),
        status: async (all, serving) => ({
          workspaces: Object.fromEntries(all.map((w) => [w.id, {
            claude: { on: serving.claude && !w.archived, running: serving.claude && running, ...(serving.claude && running ? { url: "https://claude.ai/code?environment=env_1" } : {}) },
            agy: { on: serving.agy && !w.archived, running: false },
          }])),
          machine: {
            claude: { on: serving.claude, running: serving.claude && running ? all.filter((w) => !w.archived).length : 0, total: all.filter((w) => !w.archived).length },
            agy: { on: serving.agy, running: false },
          },
        }),
      },
    });
    expect(await client.cmd("settings.update", { serve_claude: true })).toMatchObject({ ok: true });
    expect(calls).toEqual(["serving claude=true"]);
    expect(await client.cmd("workspace.create", { name: "Pebble", source: { kind: "folder", path: repo } })).toMatchObject({ ok: true });
    expect(calls).toEqual(["serving claude=true", "sync pebble true false"]);
    const first = client.states("workspace").at(-1)!.value as { host_status: unknown };
    expect(first.host_status).toEqual({ claude: { on: true, running: false }, agy: { on: false, running: false } });
    running = true;
    await client.cmd("refresh", { what: ["machine"] });
    await client.until(() => (client.states("workspace").at(-1)!.value as { host_status: { claude: { running: boolean } } }).host_status.claude.running, "running status");
    expect((client.states("workspace").at(-1)!.value as { host_status: { claude: { url?: string } } }).host_status.claude.url).toBe("https://claude.ai/code?environment=env_1");
    expect(client.states("host_status").at(-1)!.value).toEqual({ claude: { on: true, running: 1, total: 1 }, agy: { on: false, running: false } });

    expect(await client.cmd("workspace.open_session", { workspace: "pebble", harness: "claude" })).toMatchObject({
      ok: true,
      result: { url: "https://claude.ai/code?environment=env_1", harness: "claude", folder: repo },
    });

    // Turning serve_claude off shows at once: `on` comes from the stored settings, not the stale cache.
    expect(await client.cmd("settings.update", { serve_claude: false })).toMatchObject({ ok: true });
    expect(await client.cmd("workspace.update", { workspace: "pebble", name: "Pebble" })).toMatchObject({ ok: true });
    expect((client.states("workspace").at(-1)!.value as { host_status: { claude: { on: boolean; running: boolean } } }).host_status.claude).toMatchObject({ on: false, running: false });
  });

  it("migrates legacy per-workspace hosts to serve_claude/serve_agy once on startup", async () => {
    await client.ws.close();
    await daemon.close();
    const { Store } = await import("../store/index.ts");
    const store = new Store({ dataDir: join(base, "data") });
    store.runCommand("seed-legacy", (tx) => {
      tx.upsert("workspaces", "legacy", { id: "legacy", name: "legacy", folder: repo, repos: [], archived: false, hosts: { claude: true, agy: false } }, "legacy");
      tx.upsert("settings", "global", { keep_awake: "off" });
    });
    store.close();
    await boot();
    const snap1 = client.of("snapshot")[0] as unknown as { settings: { serve_claude?: boolean; serve_agy?: boolean } };
    expect(snap1.settings.serve_claude).toBe(true);
    expect(snap1.settings.serve_agy).toBe(false);
    // Subsequent startup preserves explicit settings even if workspaces change.
    expect(await client.cmd("settings.update", { serve_claude: false })).toMatchObject({ ok: true });
    await client.ws.close();
    await daemon.close();
    await boot();
    const snap2 = client.of("snapshot")[0] as unknown as { settings: { serve_claude?: boolean; serve_agy?: boolean } };
    expect(snap2.settings.serve_claude).toBe(false);
  });
});

describe("env files e2e", () => {
  const SENTINEL = "sentinel-VALUE-7f3a9c";
  let other: Client;

  beforeEach(async () => {
    writeFileSync(join(repo, ".gitignore"), ".env\n");
    writeFileSync(join(repo, ".env.example"), "# keys\nAPI_KEY=\nREGION=eu\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-m", "env template");
    writeFileSync(join(repo, ".env"), `REGION=us\nEXTRA=1\n`);
    expect(await client.cmd("workspace.create", { name: "Pebble", source: { kind: "folder", path: repo } })).toMatchObject({ ok: true });
    other = await new Client(daemon.port).open();
    const { code } = createPairCode(daemon.store);
    other.send({ type: "pair", code, device: "second phone" });
    await other.until(() => other.of("paired").length > 0, "paired");
    const token = other.of("paired")[0]!.token as string;
    other.send({ type: "hello", token, app_version: "0.0.0" });
    await other.until(() => other.of("snapshot").length > 0, "snapshot");
  });
  afterEach(() => other?.ws.terminate());

  const everything = (): string => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(readFileSync(p).toString("latin1"));
      }
    };
    walk(join(base, "data"));
    if (existsSync(join(base, ".oasis", "logs"))) walk(join(base, ".oasis", "logs"));
    return files.join("\n") + JSON.stringify(client.frames) + JSON.stringify(other.frames);
  };

  it("env.status lists template and .env keys, with no value", async () => {
    expect(await client.cmd("env.status", { workspace: "pebble", repo: "local/pebble-repo" })).toMatchObject({ ok: true });
    await client.until(() => client.states("repo_env").length > 0, "repo_env");
    const f = client.states("repo_env")[0]!;
    expect(f.id).toBe("pebble|local/pebble-repo");
    const v = f.value as { files: { path: string; ignored: boolean; tracked: boolean; keys: unknown[] }[] };
    expect(v.files).toHaveLength(1);
    expect(v.files[0]).toMatchObject({ path: ".env", ignored: true, tracked: false });
    expect(v.files[0]!.keys).toEqual([
      { key: "API_KEY", set: false, in_template: true, in_env: false },
      { key: "REGION", set: true, in_template: true, in_env: true },
      { key: "EXTRA", set: true, in_template: false, in_env: true },
    ]);
    expect(JSON.stringify(f)).not.toContain("us\"");
    expect(other.states("repo_env")).toHaveLength(0);
  });

  it("env.reveal answers the requester's ack only and is never cached by id", async () => {
    const id = "reveal-1";
    client.send({ type: "command", id, cmd: "env.reveal", args: { workspace: "pebble", repo: "local/pebble-repo", path: ".env" } });
    await client.until(() => client.of("ack").some((a) => a.id === id), "ack");
    expect(client.of("ack").find((a) => a.id === id)).toMatchObject({ ok: true, result: { path: ".env", values: { REGION: "us", EXTRA: "1" }, content: "REGION=us\nEXTRA=1\n" } });
    expect(JSON.stringify(other.frames)).not.toContain('"EXTRA"');
    expect(daemon.store.getCommandResult(id).found).toBe(false);
  });

  it("env.set keeps the value out of the database, logs and every frame, and updates the workspace summary", async () => {
    const ack = await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", values: { API_KEY: SENTINEL } });
    expect(ack).toMatchObject({ ok: true, result: { file: { path: ".env" } } });
    expect(readFileSync(join(repo, ".env"), "utf8")).toContain(SENTINEL);
    expect(statSync(join(repo, ".env")).mode & 0o777).toBe(0o600);
    expect(daemon.store.getCommandResult(ack.id as string).found).toBe(false);
    await client.until(() => client.states("repo_env").length > 0, "repo_env");
    await client.until(
      () => client.states("workspace").some((f) => (f.value as { repos: { env?: { set: number } }[] }).repos[0]?.env?.set === 3),
      "workspace summary",
    );
    const last = client.states("workspace").filter((f) => (f.value as { repos: { env?: unknown }[] }).repos[0]?.env).at(-1)!;
    expect((last.value as { repos: { env: unknown }[] }).repos[0]!.env).toEqual({ files: 1, set: 3, total: 3 });
    await other.until(() => other.states("repo_env").length > 0, "repo_env on the other client");
    // Wait for a checkpoint-free read of the db files, then look everywhere.
    expect(everything()).not.toContain(SENTINEL);
  });

  it("env.set with content replaces the file and keeps the value out of the database, logs and every frame", async () => {
    const typed = `# typed by hand\nAPI_KEY=${SENTINEL}\n\nREGION=us # here\n`;
    const ack = await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", content: typed });
    expect(ack).toMatchObject({ ok: true, result: { file: { path: ".env" } } });
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe(typed);
    expect(statSync(join(repo, ".env")).mode & 0o777).toBe(0o600);
    expect(daemon.store.getCommandResult(ack.id as string).found).toBe(false);
    await other.until(() => other.states("repo_env").length > 0, "repo_env on the other client");
    const bad = await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", content: `A=1\n${SENTINEL} oops\n` });
    expect(bad).toMatchObject({ ok: false, error: "line 2 is not KEY=value or a comment" });
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe(typed);
    expect(await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", content: "A=1", values: { A: "1" } }))
      .toMatchObject({ ok: false, error: "invalid args for env.set" });
    expect(everything()).not.toContain(SENTINEL);
  });

  it("env.set refuses a path outside the repo and a tracked file", async () => {
    expect(await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: "../.env", values: { A: "1" } })).toMatchObject({ ok: false, error: "path not allowed: ../.env" });
    expect(await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: "x/.git/.env", values: { A: "1" } })).toMatchObject({ ok: false });
    expect(await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", values: { "bad key": "1" } })).toMatchObject({ ok: false, error: "invalid args for env.set" });
  });

  it("env.template adds the only-in-.env keys with no value, and the secret never reaches the template, db, logs or frames", async () => {
    await client.cmd("env.set", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", values: { NEWKEY: SENTINEL } });
    const ack = await client.cmd("env.template", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", add: ["EXTRA", "NEWKEY", "REGION"] });
    expect(ack).toMatchObject({ ok: true, result: { file: { path: ".env", template: ".env.example" } } });
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("# keys\nAPI_KEY=\nREGION=eu\nEXTRA=\nNEWKEY=\n");
    expect(readFileSync(join(repo, ".env.example"), "utf8")).not.toContain(SENTINEL);
    expect(daemon.store.getCommandResult(ack.id as string).found).toBe(false);
    await client.until(() => client.states("repo_env").length > 1, "repo_env");
    expect(everything()).not.toContain(SENTINEL);
    expect(await client.cmd("env.template", { workspace: "pebble", repo: "local/pebble-repo", path: "../.env", add: ["A"] })).toMatchObject({ ok: false });
    expect(await client.cmd("env.template", { workspace: "pebble", repo: "local/pebble-repo", path: ".env", add: ["bad key"] })).toMatchObject({ ok: false, error: "invalid args for env.template" });
  });

  it("fs.read refuses .env and still reads .env.example", async () => {
    expect(await client.cmd("fs.read", { workspace: "pebble", path: ".env" })).toMatchObject({ ok: false, error: "env_file: Open it in Environment" });
    expect(await client.cmd("fs.read", { workspace: "pebble", path: ".env.example" })).toMatchObject({ ok: true });
  });
});
