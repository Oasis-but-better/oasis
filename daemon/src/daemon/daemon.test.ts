// End-to-end daemon socket tests: pairing, hello, workspace CRUD, github.repos, fs.browse, settings, keep-awake.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { commitFile, sh, tmp } from "../github/testkit.ts";
import { fixedClock } from "../core/clock.ts";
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

    expect(await client.cmd("workspace.delete", { workspace: "pebble" })).toMatchObject({ ok: true, result: { deleted: false } });
    expect(await client.cmd("workspace.delete", { workspace: "pebble", force: true })).toMatchObject({ ok: true, result: { deleted: true } });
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
    expect(await client.cmd("refresh", { what: ["limits"] })).toMatchObject({ ok: true, result: { refreshed: ["limits"], skipped: [] } });
    expect(await client.cmd("refresh", { what: ["limits"] })).toMatchObject({ ok: true, result: { refreshed: [], skipped: ["limits"] } });
    expect(await client.cmd("refresh", { what: ["nope"] })).toMatchObject({ ok: false });
  });

  it("settings.update worker_homes only allows claude-code and codex", async () => {
    expect(await client.cmd("settings.update", { worker_homes: { codex: "~/.codex-work" } })).toMatchObject({ ok: true });
    expect(await client.cmd("settings.update", { worker_homes: { antigravity: "~/.agy" } })).toMatchObject({ ok: false, error: expect.stringContaining("no config folder") });
  });

  it("keep awake: snapshot state, settings.update always holds caffeinate, off kills it, exit kills it", async () => {
    const spawned: { args: string[]; killed: boolean }[] = [];
    client.ws.terminate();
    await daemon.close();
    await boot({ awakeSpawner: (args) => { const r = { args, killed: false }; spawned.push(r); return { kill: () => void (r.killed = true), onExit: () => undefined }; } });
    expect(client.of("snapshot")[0]!.keep_awake).toMatchObject({ held: true, reason: "Always on" });
    expect((client.of("snapshot")[0]!.settings as Record<string, unknown>).keep_awake).toBe("always");
    expect(await client.cmd("settings.update", { keep_awake: "always", keep_awake_on_battery: true })).toMatchObject({ ok: true });
    expect(spawned).toHaveLength(1);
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

  describe("plan limit accounts", () => {
    const CLAUDE_USAGE = "Current session: 10% used\nCurrent week (all models): 20% used\n";
    const jwt = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.y`;
    const runner = (claudeEmail: () => string) => ({
      async run(cmd: string, args: readonly string[]) {
        const none = { code: 127, stdout: "", stderr: "", notFound: true };
        if (args[0] === "--version" && ["claude", "codex", "agy"].includes(cmd)) return { code: 0, stdout: "1.0.0", stderr: "" };
        if (cmd === "claude" && args[0] === "auth") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: claudeEmail() }), stderr: "" };
        if (cmd === "claude" && args[0] === "-p") return { code: 0, stdout: CLAUDE_USAGE, stderr: "" };
        if (cmd === "codex" && args[0] === "login") return { code: 0, stdout: "Logged in using ChatGPT", stderr: "" };
        // Antigravity is signed in and reports usage, but its status has no email.
        if (cmd === "agy" && args[0] === "-p") {
          const g = { name: "Pro", buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "2026-12-01T00:00:00Z" }] };
          return { code: 0, stdout: JSON.stringify({ status: "SUCCESS", command: { data: { groups: [g] } } }), stderr: "" };
        }
        return none;
      },
    });
    const codexLog = (timestamp: string) => {
      mkdirSync(join(base, ".codex", "sessions"), { recursive: true });
      writeFileSync(join(base, ".codex", "auth.json"), JSON.stringify({ tokens: { id_token: jwt("codex@example.com") } }));
      const rl = { primary: { used_percent: 40, window_minutes: 300, resets_at: 1797868653 }, plan_type: "plus" };
      writeFileSync(join(base, ".codex", "sessions", "a.jsonl"), JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", rate_limits: rl } }) + "\n");
    };
    const limitsAfterRefresh = async (claudeEmail: () => string) => {
      client.ws.terminate();
      await daemon.close();
      const clock = fixedClock(new Date());
      await boot({ cliRunner: runner(claudeEmail), clock });
      // The startup read may race the first CLI probe, so read limits again once probed; poll the store.
      expect(await client.cmd("refresh", { what: ["worker_clis"] })).toMatchObject({ ok: true });
      clock.advance(60_000); // past the refresh debounce of the startup read
      await client.cmd("refresh", { what: ["limits"] });
      await new Promise<void>((res, rej) => {
        const t0 = Date.now();
        const tick = () => (daemon.store.list<{ account?: string }>("limits").some((l) => l.account) ? res() : Date.now() - t0 > 10_000 ? rej(new Error("no labelled limits")) : void setTimeout(tick, 20));
        tick();
      });
      return new Map(daemon.store.list<{ provider: string; group?: string; account?: string; read_at: string }>("limits").map((l) => [`${l.provider}:${l.group ?? ""}`, l]));
    };

    it("labels Claude and a fresh Codex reading, never Antigravity", async () => {
      codexLog(new Date(Date.now() + 60_000).toISOString());
      const m = await limitsAfterRefresh(() => "me@example.com");
      expect(m.get("claude-code:")!.account).toBe("me@example.com");
      expect(m.get("codex:")!.account).toBe("codex@example.com");
      expect(m.get("antigravity:Pro")).toBeDefined();
      expect(m.get("antigravity:Pro")!.account).toBeUndefined();
    });

    it("labels the reading at start, with no refresh", async () => {
      client.ws.terminate();
      await daemon.close();
      const slow = runner(() => "me@example.com");
      await boot({
        cliRunner: {
          run: async (cmd: string, args: readonly string[]) => {
            if (args[0] === "auth") await new Promise((r) => setTimeout(r, 200));
            return slow.run(cmd, args);
          },
        },
      });
      const claude = () => daemon.store.get<{ account?: string }>("limits", "claude-code:");
      for (let i = 0; i < 300 && !claude(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(claude()?.account).toBe("me@example.com");
    });

    it("leaves a Codex reading older than the sign-in unlabelled and keeps its own read_at", async () => {
      codexLog("2020-01-01T00:00:00.000Z");
      const m = await limitsAfterRefresh(() => "me@example.com");
      expect(m.get("codex:")!.account).toBeUndefined();
      expect(m.get("codex:")!.read_at).toBe("2020-01-01T00:00:00.000Z");
    });

    it("drops readings labelled with a previous account when the CLI account changes", async () => {
      codexLog(new Date(Date.now() + 60_000).toISOString());
      let email = "old@example.com";
      const m = await limitsAfterRefresh(() => email);
      expect(m.get("claude-code:")!.account).toBe("old@example.com");
      email = "new@example.com";
      expect(await client.cmd("refresh", { what: ["worker_clis"] })).toMatchObject({ ok: true });
      await client.until(() => client.states("plan_limit").some((f) => f.id === "claude-code:" && f.value === null), "stale claude limits cleared");
      expect(daemon.store.get("limits", "claude-code:")).toBeUndefined();
      expect(daemon.store.get("limits", "antigravity:Pro")).toBeDefined();
    });
  });
});

describe("workspace.open_app e2e", () => {
  it("opens the app for the workspace's own folder, and is refused over the socket when the app is missing", async () => {
    client.ws.terminate();
    await daemon.close();
    const opened: string[][] = [];
    const apps = new Set(["/Applications/Claude.app"]);
    await boot({
      cliRunner: { run: async (cmd, args) => (cmd === "/usr/bin/open" ? (opened.push([...args]), { code: 0, stdout: "", stderr: "" }) : { code: 127, stdout: "", stderr: "", notFound: true }) },
      appFs: { exists: (p) => apps.has(p) || p === repo, list: () => [] },
    });
    await client.cmd("workspace.create", { name: "Pebble", source: { kind: "folder", path: repo } });
    expect(await client.cmd("workspace.open_app", { workspace: "pebble", provider: "claude-code" })).toMatchObject({ ok: true, result: { opened: true, app: "Claude", with_folder: true } });
    expect(opened).toEqual([["-a", "/Applications/Claude.app", `claude://code/new?folder=${encodeURIComponent(repo)}`]]);
    expect(await client.cmd("workspace.open_app", { workspace: "pebble", provider: "codex" })).toMatchObject({ ok: false, error: expect.stringContaining("not installed") });
    expect(await client.cmd("workspace.open_app", { workspace: "pebble", provider: "kimi" })).toMatchObject({ ok: false });
  });
});

