// The one workspace store: the daemon's. Reads open the SQLite file (safe beside a running daemon, WAL).
// Writes go to the daemon over its local WebSocket when it runs, so the app sees them at once; otherwise the
// same command handlers run in this process against the store.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { CommandArgs, CommandName, GithubRepo, SnapshotFrame, Workspace } from "../contract/index.ts";
import { createBus } from "../core/index.ts";
import { CommandError } from "../github/exec.ts";
import type { Runner as GhRunner } from "../github/exec.ts";
import { GitHub } from "../github/gh.ts";
import { hashToken, issueToken } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { createSettingsHandlers } from "../daemon/handlers.ts";
import { createWorkspaceHandlers, ensureSkillsWorkspace, migrateHostSettings, readHostServing, WorkspaceManager, type HostServing } from "../workspace/index.ts";
import { readConfig, skillsRepoPath, workspacesRoot } from "./config.ts";
import type { CliContext } from "./context.ts";
import { daemonRunning, portOf } from "./daemonctl.ts";
import { createHostsControl } from "./hosts.ts";

export interface Ack {
  ok: boolean;
  error?: string;
  result?: Record<string, unknown>;
}

function withStore<T>(ctx: CliContext, fn: (s: Store) => T): T {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** Machine-level host serving flags, migrating from legacy per-workspace `hosts` once if needed. */
export function readHostSettings(ctx: CliContext): HostServing {
  return withStore(ctx, (s) => migrateHostSettings(s));
}

/** Auto-register `~/skills` as its own Oasis workspace when present on disk. */
export async function registerSkillsWorkspace(ctx: Pick<CliContext, "paths"> & Partial<Pick<CliContext, "clock">>, skillsDir?: string): Promise<Workspace | undefined> {
  const dir = skillsDir ?? skillsRepoPath(ctx.paths, readConfig(ctx.paths));
  const store = new Store({ dataDir: ctx.paths.data, ...(ctx.clock ? { clock: ctx.clock } : {}) });
  try {
    return (await ensureSkillsWorkspace(store, dir))?.workspace;
  } finally {
    store.close();
  }
}

/** Workspaces with their repos, as the daemon stores them. */
export function listWorkspaces(ctx: CliContext): Workspace[] {
  return withStore(ctx, (s) => s.list<Workspace>("workspaces").map((w) => ({ ...w, repos: s.list("repos", w.id).length > 0 ? s.list("repos", w.id) : (w.repos ?? []) })));
}

/** `gh` through the context's runner, so tests fake it. */
function ghRunner(ctx: CliContext): GhRunner {
  return async (args, opts = {}) => {
    const r = await ctx.runner.run("gh", args, { ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    if (r.code !== 0) throw new CommandError("gh", args, r.code, r.stderr, r.stdout);
    return { stdout: r.stdout, stderr: r.stderr };
  };
}

/** The owner's GitHub repos, newest first, through `gh` (never prompts). `error` says why there is no list. */
export async function listGithubRepos(ctx: CliContext): Promise<{ repos: GithubRepo[]; error?: string }> {
  try {
    const login = (await ghRunner(ctx)(["api", "user", "--jq", ".login"]).catch(() => ({ stdout: "" }))).stdout.trim();
    const repos = await new GitHub(ghRunner(ctx)).listUserRepos(login || undefined);
    return { repos: repos.sort((a, b) => (b.pushed_at || b.updated_at).localeCompare(a.pushed_at || a.updated_at)) };
  } catch (e) {
    const probe = await ctx.runner.run("gh", ["auth", "status"], { timeoutMs: 20_000 });
    if (probe.notFound) return { repos: [], error: "gh is not installed. Install it on the Setup screen" };
    if (probe.code !== 0) return { repos: [], error: "gh is not signed in. Run: gh auth login" };
    return { repos: [], error: `Could not list repos: ${(e instanceof CommandError ? e.stderr : (e as Error).message).trim().split("\n")[0] ?? "unknown error"}` };
  }
}

async function direct<C extends CommandName>(ctx: CliContext, cmd: C, args: CommandArgs<C>): Promise<Ack> {
  const config = readConfig(ctx.paths);
  const hosts = createHostsControl(ctx);
  const manager = new WorkspaceManager(new GitHub(ghRunner(ctx)), workspacesRoot(ctx.paths, config), ctx.paths.userHome);
  const handler = [...createWorkspaceHandlers({ manager, hosts }), ...createSettingsHandlers(hosts)].find((h) => h.cmd === cmd);
  if (!handler) return { ok: false, error: `unknown command: ${cmd}` };
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    migrateHostSettings(store);
    const c = { store, clock: ctx.clock, bus: createBus() };
    const h = handler as unknown as { prepare?(a: unknown, c: unknown): Promise<unknown>; apply(tx: unknown, a: unknown, p: unknown, c: unknown): unknown };
    const prepared = h.prepare ? await h.prepare(args, c) : undefined;
    const { result } = store.runCommand(randomUUID(), (tx) => h.apply(tx, args, prepared, c));
    const plain = result !== null && typeof result === "object" && !Array.isArray(result);
    return { ok: true, ...(plain ? { result: result as Record<string, unknown> } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    store.close();
  }
}

/** A loopback token for the CLI, kept in `~/.oasis/cli-token` and checked against the store. */
function cliToken(ctx: CliContext): string {
  const file = join(ctx.paths.root, "cli-token");
  return withStore(ctx, (store) => {
    if (existsSync(file)) {
      const t = readFileSync(file, "utf8").trim();
      if (t && store.isTokenValid(hashToken(t))) return t;
    }
    const t = issueToken(store, "cli");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, t + "\n", { mode: 0o600 });
    chmodSync(file, 0o600);
    return t;
  });
}

function viaDaemon(ctx: CliContext, cmd: string, args: unknown, timeoutMs: number): Promise<Ack> {
  const token = cliToken(ctx);
  const id = randomUUID();
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${portOf(ctx)}`);
    const done = (a: Ack) => {
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on("error", () => undefined);
      ws.close();
      resolve(a);
    };
    const timer = setTimeout(() => done({ ok: false, error: "the daemon did not answer" }), timeoutMs);
    ws.on("error", (e) => done({ ok: false, error: `cannot reach the daemon: ${e.message}` }));
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token, app_version: ctx.version })));
    ws.on("message", (data) => {
      let f: { type?: string; id?: string; ok?: boolean; error?: string; result?: Record<string, unknown>; code?: string };
      try {
        f = JSON.parse(data.toString()) as typeof f;
      } catch {
        return;
      }
      if (f.type === "snapshot") ws.send(JSON.stringify({ type: "command", id, cmd, args }));
      else if (f.type === "error") done({ ok: false, error: `daemon refused the CLI: ${f.code}` });
      else if (f.type === "ack" && f.id === id) done({ ok: f.ok === true, ...(f.error ? { error: f.error } : {}), ...(f.result ? { result: f.result } : {}) });
    });
  });
}

/** Run a workspace command: over the daemon's connection when it runs, else in this process. */
export function workspaceCommand<C extends CommandName>(ctx: CliContext, cmd: C, args: CommandArgs<C>, timeoutMs = 5 * 60_000): Promise<Ack> {
  return daemonRunning(ctx) ? viaDaemon(ctx, cmd, args, timeoutMs) : direct(ctx, cmd, args);
}

/** The daemon's `snapshot` over its local connection (the TUI reads workspaces, host state and agent CLIs from it). Undefined when the daemon does not run or answer. */
export function daemonSnapshot(ctx: CliContext, timeoutMs = 10_000): Promise<SnapshotFrame | undefined> {
  if (!daemonRunning(ctx)) return Promise.resolve(undefined);
  const token = cliToken(ctx);
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${portOf(ctx)}`);
    const done = (s: SnapshotFrame | undefined) => {
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on("error", () => undefined);
      ws.close();
      resolve(s);
    };
    const timer = setTimeout(() => done(undefined), timeoutMs);
    ws.on("error", () => done(undefined));
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token, app_version: ctx.version })));
    ws.on("message", (data) => {
      try {
        const f = JSON.parse(data.toString()) as { type?: string };
        if (f.type === "snapshot") done(f as SnapshotFrame);
        else if (f.type === "error") done(undefined);
      } catch {
        // not JSON: ignore
      }
    });
  });
}
