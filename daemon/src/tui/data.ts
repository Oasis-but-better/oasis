// What the screens read. Every reader goes through the CLI context (its runner and paths), so tests fake it.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { useEffect, useState } from "react";
import { AGENT_CLIS, checkAgentCli, checkTailscale, type CheckResult } from "../cli/checks.ts";
import { readConfig, skillsRepoPath, type Config } from "../cli/config.ts";
import type { CliContext } from "../cli/context.ts";
import { daemonRunning, portOf, readPid } from "../cli/daemonctl.ts";
import { runTool } from "../cli/runner.ts";
import { createHostsControl } from "../cli/hosts.ts";
import { autostartEnabled, jobLoaded } from "../cli/launchd.ts";
import { UPDATE_LABEL } from "../cli/paths.ts";
import { defaultProfile, PROFILES, profilePolicy, readPolicy, readState as readPowerState, type PowerPolicy, type Profile } from "../cli/power.ts";
import { liveSlot, readState as readSlots, type AppState, type Slot } from "../cli/slots.ts";
import { daemonSnapshot, listWorkspaces, readHostSettings, workspaceCommand } from "../cli/wsStore.ts";
import type { FactoryLoopState, FactoryRun, MachineHostStatus, PostMergeReport, PrReviewSignal, WorkerCliStatus, Workspace, WorkspaceHostStatus } from "../contract/index.ts";
import type { HostServing } from "../workspace/hostsControl.ts";
import { listDevices } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { useJob } from "./services.ts";

/** Load once on mount and again after every finished job, and on `reload()`. */
export function useLoad<T>(load: () => Promise<T>): { data: T | undefined; error?: string; loading: boolean; reload: () => void } {
  const { seq } = useJob();
  const [n, setN] = useState(0);
  const [state, setState] = useState<{ data: T | undefined; error?: string; loading: boolean }>({ data: undefined, loading: true });
  useEffect(() => {
    let dead = false;
    setState((s) => ({ ...s, loading: true }));
    load().then(
      (data) => !dead && setState({ data, loading: false }),
      (e: unknown) => !dead && setState((s) => ({ ...s, error: (e as Error).message, loading: false })),
    );
    return () => void (dead = true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq, n]);
  return { ...state, reload: () => setN((x) => x + 1) };
}

function withStore<T>(ctx: CliContext, fn: (s: Store) => T): T {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** Paired devices with a live token: id is the hash prefix `oasis pair --revoke` takes. */
export function pairedDevices(ctx: CliContext): { id: string; device: string; created_at: string }[] {
  if (!existsSync(join(ctx.paths.data, "oasis.db"))) return [];
  return withStore(ctx, listDevices)
    .filter((t) => t.revoked_at === null)
    .map((t) => ({ id: t.hash.slice(0, 12), device: t.device, created_at: t.created_at }));
}

export interface DaemonInfo {
  running: boolean;
  pid: number | null;
  port: number;
  version: string;
  build?: string;
  slot: Slot | null;
  autostart: boolean;
  tailscale: CheckResult;
  paired: number;
}

export async function daemonInfo(ctx: CliContext): Promise<DaemonInfo> {
  const state = readSlots(ctx.paths);
  return {
    running: daemonRunning(ctx),
    pid: readPid(ctx),
    port: portOf(ctx),
    version: ctx.version,
    ...(state.commit ? { build: state.commit.slice(0, 7) } : {}),
    slot: liveSlot(ctx.paths),
    autostart: autostartEnabled(ctx),
    tailscale: await checkTailscale(ctx.runner),
    paired: pairedDevices(ctx).length,
  };
}

export interface WorkspaceRow extends Workspace {
  host_status?: WorkspaceHostStatus;
}

/** Workspaces with live host state: from the daemon when it runs, else the store plus a local host check. */
export async function workspaceRows(ctx: CliContext): Promise<{
  rows: WorkspaceRow[];
  source: "daemon" | "store";
  workers?: WorkerCliStatus[];
  reviews: PrReviewSignal[];
  postMerges: PostMergeReport[];
  serving: HostServing;
  machineHostStatus: MachineHostStatus;
}> {
  const snap = await daemonSnapshot(ctx);
  if (snap) {
    const serving: HostServing = { claude: snap.settings.serve_claude === true, agy: snap.settings.serve_agy === true };
    const activeCount = snap.workspaces.filter((w) => !w.archived).length;
    return {
      rows: snap.workspaces,
      source: "daemon",
      ...(snap.worker_clis ? { workers: snap.worker_clis } : {}),
      reviews: snap.pr_reviews ?? [],
      postMerges: snap.post_merges ?? [],
      serving,
      machineHostStatus: snap.host_status ?? { claude: { on: serving.claude, running: 0, total: activeCount }, agy: { on: serving.agy, running: false } },
    };
  }
  const rows = listWorkspaces(ctx);
  const serving = readHostSettings(ctx);
  const status = await createHostsControl(ctx).status(rows, serving);
  const reviews = existsSync(join(ctx.paths.data, "oasis.db")) ? withStore(ctx, (s) => s.list<PrReviewSignal>("pr_reviews")) : [];
  return {
    rows: rows.map((w) => ({ ...w, ...(status.workspaces[w.id] ? { host_status: status.workspaces[w.id] } : {}) })),
    source: "store",
    reviews,
    postMerges: [],
    serving,
    machineHostStatus: status.machine,
  };
}

export async function dismissReviewSignal(ctx: CliContext, id: string): Promise<{ ok: boolean; error?: string }> {
  if (daemonRunning(ctx)) return workspaceCommand(ctx, "pr.review_ack", { id });
  withStore(ctx, (s) => s.remove("pr_reviews", id));
  return { ok: true };
}

export interface AgentInfo {
  config: Config;
  serving: HostServing;
  machineHostStatus: MachineHostStatus;
  agyHost: string;
  workspaces: WorkspaceRow[];
  source: "daemon" | "store";
  clis: { id: string; label: string; installed: boolean; signedIn: boolean; version?: string; hint?: string }[];
}

export async function agentInfo(ctx: CliContext): Promise<AgentInfo> {
  const { rows, source, workers, serving, machineHostStatus } = await workspaceRows(ctx);
  const agy = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "status"], { timeoutMs: 20_000 });
  const agyHost = agy.notFound ? "agy not installed" : (agy.stdout.trim() || agy.stderr.trim() || `exit ${agy.code}`).split("\n")[0]!;
  const clis = await Promise.all(
    AGENT_CLIS.map(async (c) => {
      const w = workers?.find((x) => x.provider === c.id);
      if (w) return { id: c.id, label: c.label, installed: w.installed, signedIn: w.signed_in, ...(w.version ? { version: w.version } : {}), hint: w.signed_in ? undefined : c.loginHint };
      const r = await checkAgentCli(ctx.runner, c, ctx.paths.userHome);
      const v = r.status === "missing" ? "" : (await runTool(ctx.runner, ctx.paths.userHome, c.id, ["--version"], { timeoutMs: 15_000 })).stdout.trim().split("\n")[0] ?? "";
      return { id: c.id, label: c.label, installed: r.status !== "missing", signedIn: r.status === "ok", ...(v ? { version: v } : {}), hint: r.status === "ok" ? undefined : r.hint };
    }),
  );
  return { config: readConfig(ctx.paths), serving, machineHostStatus, agyHost, workspaces: rows.filter((w) => !w.archived), source, clis };
}

export interface UpdateInfo {
  version: string;
  slots: AppState;
  live: Slot | null;
  scheduled: boolean;
  loaded: boolean;
}

export async function updateInfo(ctx: CliContext): Promise<UpdateInfo> {
  const scheduled = existsSync(join(ctx.paths.launchAgents, `${UPDATE_LABEL}.plist`));
  return { version: ctx.version, slots: readSlots(ctx.paths), live: liveSlot(ctx.paths), scheduled, loaded: scheduled && (await jobLoaded(ctx, UPDATE_LABEL)) };
}

export const skillsRepo = (ctx: CliContext): string => skillsRepoPath(ctx.paths, readConfig(ctx.paths));

export interface PowerInfo {
  policy: PowerPolicy;
  saved: boolean;
  profile: Profile | "custom";
  kind: "desktop" | "laptop";
}

export async function powerInfo(ctx: CliContext): Promise<PowerInfo> {
  const kind = (await readPowerState(ctx.runner)).kind;
  let saved: PowerPolicy | undefined;
  try {
    saved = readPolicy(ctx.paths);
  } catch {
    saved = undefined;
  }
  const policy = saved ?? profilePolicy(defaultProfile(kind));
  const same = (p: Profile) => JSON.stringify(profilePolicy(p)) === JSON.stringify(policy);
  return { policy, saved: saved !== undefined, profile: PROFILES.find(same) ?? "custom", kind };
}

export interface FactoryInfo {
  daemonUp: boolean;
  workspaces: Workspace[];
  states: FactoryLoopState[];
  runs: FactoryRun[];
}

export async function factoryData(ctx: CliContext): Promise<FactoryInfo> {
  const snap = await daemonSnapshot(ctx);
  if (snap) {
    return {
      daemonUp: true,
      workspaces: snap.workspaces.filter((w) => !w.archived),
      states: snap.factory_states ?? [],
      runs: snap.factory_runs ?? [],
    };
  }
  const workspaces = listWorkspaces(ctx).filter((w) => !w.archived);
  const runs = existsSync(join(ctx.paths.data, "oasis.db")) ? withStore(ctx, (s) => s.list<FactoryRun>("factory_runs")) : [];
  return { daemonUp: false, workspaces, states: [], runs };
}

export async function repoOpenIssues(ctx: CliContext, repoId: string, cwd: string): Promise<{ number: number; title: string }[]> {
  const r = await ctx.runner.run("gh", ["issue", "list", "-R", repoId, "--state", "open", "--limit", "15", "--json", "number,title"], { cwd, timeoutMs: 20_000 });
  if (r.code !== 0) return [];
  try {
    return JSON.parse(r.stdout || "[]") as { number: number; title: string }[];
  } catch {
    return [];
  }
}
