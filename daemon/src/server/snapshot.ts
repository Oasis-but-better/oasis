// Builds the `snapshot` frame from the store's state tables.

import type {
  TailnetPeerInfo, LeadCatalogProvider, Plan, WorkerCliStatus, PlanLimit, PullRequest, Repo, Settings, SnapshotFrame, Task, UsageSummary, Workspace,
} from "../contract/index.ts";
import type { Store } from "../store/index.ts";

export interface MachineInfo {
  id: string;
  name: string;
  model: string;
  version: string;
  host?: string;
}

export const DEFAULT_SETTINGS: Settings = {
  pushback: "balanced",
  agent_provider: "deepseek",
  worker_provider: "antigravity",
  auto_rebase: true,
  max_workers: 3,
  compact_prune_ratio: 0.5,
  compact_summary_ratio: 0.8,
  compact_keep_turns: 10,
  decisions_export: false,
};

export const EMPTY_USAGE: UsageSummary = {
  billing: "api",
  cost_today: 0,
  cost_7d_avg: 0,
  tokens_today: 0,
  tokens_in_today: 0,
  tokens_out_today: 0,
  cache_hit_ratio: 0,
};

export function buildSnapshot(store: Store, machine: MachineInfo, usage?: () => UsageSummary, leadCatalog?: () => LeadCatalogProvider[], workerClis?: () => WorkerCliStatus[], peers: TailnetPeerInfo[] = []): SnapshotFrame {
  const workspaces = store.list<Workspace>("workspaces").map((w) => {
    const repos = store.list<Repo>("repos", w.id);
    return { ...w, repos: repos.length > 0 ? repos : (w.repos ?? []) };
  });
  return {
    type: "snapshot",
    machine: { id: machine.id, name: machine.name, version: machine.version, ...(machine.host ? { host: machine.host } : {}) },
    workspaces,
    tasks: store.list<Task>("tasks"),
    prs: store.list<PullRequest>("prs"),
    plans: store.list<Plan>("plans"),
    plan_limits: store.list<PlanLimit>("limits"),
    usage: usage ? usage() : EMPTY_USAGE,
    settings: { ...DEFAULT_SETTINGS, ...(store.get<Partial<Settings>>("settings", "global") ?? {}) },
    ...(leadCatalog ? { lead_catalog: leadCatalog() } : {}),
    ...(workerClis ? { worker_clis: workerClis() } : {}),
    peers,
  };
}
