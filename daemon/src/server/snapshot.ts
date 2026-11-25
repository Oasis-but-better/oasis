// Builds the `snapshot` frame from the store's state tables.

import type {
  TailnetPeerInfo, KeepAwakeState, ReadinessCheck, LeadAccount, LeadCatalogProvider, ToolStatus, Plan, WorkerCliStatus, PlanLimit, PullRequest, Repo, Settings, SnapshotFrame, Task, UsageSummary, WeekStats, Workspace,
} from "../contract/index.ts";
import type { Store } from "../store/index.ts";
import { workerCapabilities } from "../workers/capabilities.ts";

export interface MachineInfo {
  id: string;
  name: string;
  model: string;
  version: string;
  host?: string;
  /** When this daemon started (ISO time). */
  started_at?: string;
  /** The tailnet domain, when Tailscale is running. */
  tailnet?: string;
}

export const DEFAULT_SETTINGS: Settings = {
  pushback: "balanced",
  agent_provider: "deepseek",
  worker_provider: "antigravity",
  auto_rebase: true,
  max_workers: 3,
  compact_prune_ratio: 0.5,
  compact_summary_ratio: 0.8,
  compact_keep_turns: 4,
  compact_keep_tokens: 12_000,
  decisions_export: false,
  keep_awake: "while_working",
  keep_awake_on_battery: false,
};

export const EMPTY_USAGE: UsageSummary = {
  billing: "api",
  cost_today: 0,
  cost_7d_avg: 0,
  tokens_today: 0,
  tokens_in_today: 0,
  tokens_out_today: 0,
  tokens_cache_read_today: 0,
  tokens_cache_write_today: 0,
  cache_hit_ratio: 0,
};

export function buildSnapshot(store: Store, machine: MachineInfo, usage?: () => UsageSummary, leadCatalog?: () => LeadCatalogProvider[], workerClis?: () => WorkerCliStatus[], peers: TailnetPeerInfo[] = [], githubLogin?: string, tools?: () => ToolStatus[], stats?: () => WeekStats, leadAccount?: LeadAccount, workerCaps?: () => SnapshotFrame["worker_capabilities"], readiness?: () => ReadinessCheck[], keepAwake?: () => KeepAwakeState | undefined): SnapshotFrame {
  const workspaces = store.list<Workspace>("workspaces").map((w) => {
    const repos = store.list<Repo>("repos", w.id);
    return { ...w, repos: repos.length > 0 ? repos : (w.repos ?? []) };
  });
  return {
    type: "snapshot",
    machine: { id: machine.id, name: machine.name, version: machine.version, ...(machine.host ? { host: machine.host } : {}), ...(machine.started_at ? { started_at: machine.started_at } : {}), ...(machine.tailnet ? { tailnet: machine.tailnet } : {}) },
    workspaces,
    tasks: store.list<Task>("tasks"),
    prs: store.list<PullRequest>("prs"),
    plans: store.list<Plan>("plans"),
    plan_limits: store.list<PlanLimit>("limits"),
    usage: usage ? usage() : EMPTY_USAGE,
    settings: { ...DEFAULT_SETTINGS, ...(store.get<Partial<Settings>>("settings", "global") ?? {}) },
    ...(leadCatalog ? { lead_catalog: leadCatalog() } : {}),
    ...(workerClis ? { worker_clis: workerClis() } : {}),
    worker_capabilities: workerCaps?.() ?? workerCapabilities({}),
    ...(leadAccount ? { lead_account: leadAccount } : {}),
    ...(tools ? { tools: tools() } : {}),
    ...(stats ? { stats: stats() } : {}),
    ...(readiness && readiness().length > 0 ? { readiness: readiness() } : {}),
    ...(keepAwake?.() ? { keep_awake: keepAwake() } : {}),
    ...(githubLogin ? { github_login: githubLogin } : {}),
    peers,
  };
}
