// Builds the `snapshot` frame from the store's state tables.

import type {
  EnvState, TailnetPeerInfo, KeepAwakeState, ReadinessCheck, LeadCatalogProvider, ToolStatus, Plan, WorkerCliStatus, PlanLimit, PullRequest, Repo, Settings, SnapshotFrame, Task, UsageSummary, WeekStats, Workspace,
} from "../contract/index.ts";
import { WORKER_PROVIDERS, isActiveProvider } from "../contract/index.ts";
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
  /** `false` while agents are off. */
  agents?: boolean;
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

const isProvider = (p: unknown): boolean => p === undefined || (WORKER_PROVIDERS as readonly unknown[]).includes(p);

/** Drops keys of a provider map that name a removed provider (a stored `gemini` entry). */
function onlyProviderKeys<T>(m: Partial<Record<string, T>> | undefined): Partial<Record<string, T>> | undefined {
  if (!m) return m;
  return Object.fromEntries(Object.entries(m).filter(([p]) => isProvider(p)));
}

/** Stored settings may still name a removed worker provider (Gemini CLI): fall back to the default and drop its map keys. */
function cleanSettings(s: Settings): Settings {
  const out = { ...s };
  if (!isProvider(out.worker_provider)) out.worker_provider = DEFAULT_SETTINGS.worker_provider;
  if (out.worker_models) out.worker_models = onlyProviderKeys(out.worker_models) as Settings["worker_models"];
  if (out.worker_homes) out.worker_homes = onlyProviderKeys(out.worker_homes) as Settings["worker_homes"];
  return out;
}

export function buildSnapshot(store: Store, machine: MachineInfo, usage?: () => UsageSummary, leadCatalog?: () => LeadCatalogProvider[], workerClis?: () => WorkerCliStatus[], peers: TailnetPeerInfo[] = [], githubLogin?: string, tools?: () => ToolStatus[], stats?: () => WeekStats, workerCaps?: () => SnapshotFrame["worker_capabilities"], readiness?: () => ReadinessCheck[], keepAwake?: () => KeepAwakeState | undefined, env?: () => Record<string, EnvState>): SnapshotFrame {
  const workspaces = store.list<Workspace>("workspaces").map((w) => {
    const repos = store.list<Repo>("repos", w.id);
    const clean = { ...w, repos: repos.length > 0 ? repos : (w.repos ?? []) };
    if (!isProvider(clean.worker_provider)) clean.worker_provider = DEFAULT_SETTINGS.worker_provider;
    if (clean.worker_models) clean.worker_models = onlyProviderKeys(clean.worker_models) as Workspace["worker_models"];
    return clean;
  });
  return {
    type: "snapshot",
    machine: { id: machine.id, name: machine.name, version: machine.version, ...(machine.host ? { host: machine.host } : {}), ...(machine.started_at ? { started_at: machine.started_at } : {}), ...(machine.tailnet ? { tailnet: machine.tailnet } : {}), ...(machine.agents === false ? { agents: false } : {}) },
    workspaces,
    tasks: store.list<Task>("tasks").filter((t) => isProvider(t.provider)),
    prs: store.list<PullRequest>("prs"),
    plans: store.list<Plan>("plans"),
    plan_limits: store.list<PlanLimit>("limits").filter((l) => isActiveProvider(l.provider)),
    usage: usage ? usage() : EMPTY_USAGE,
    settings: cleanSettings({ ...DEFAULT_SETTINGS, ...(store.get<Partial<Settings>>("settings", "global") ?? {}) }),
    ...(leadCatalog ? { lead_catalog: leadCatalog() } : {}),
    ...(workerClis ? { worker_clis: workerClis() } : {}),
    worker_capabilities: workerCaps?.() ?? workerCapabilities({}),
    ...(tools ? { tools: tools() } : {}),
    ...(stats ? { stats: stats() } : {}),
    ...(readiness && readiness().length > 0 ? { readiness: readiness() } : {}),
    ...(keepAwake?.() ? { keep_awake: keepAwake() } : {}),
    ...(githubLogin ? { github_login: githubLogin } : {}),
    peers,
    ...(env ? { env: env() } : {}),
  };
}
