// Builds the `snapshot` frame from the store's state tables.

import type {
  FactoryLoopState, FactoryRun, GithubAccount, KeepAwakeState, MachineHostStatus, MachineStatus, PairedDevice, PostMergeReport, PrReviewSignal, ReadinessCheck, Repo, Settings, SnapshotFrame, TailnetDevice, TailnetOwner, TailnetPeerInfo, ToolStatus, WorkerCliStatus, Workspace,
} from "../contract/index.ts";
import { WORKER_PROVIDERS } from "../contract/index.ts";
import type { Store } from "../store/index.ts";

export interface MachineInfo {
  id: string;
  name: string;
  model: string;
  version: string;
  host?: string;
  started_at?: string;
  tailnet?: string;
  workspace_root?: string;
}

export const DEFAULT_SETTINGS: Settings = {
  keep_awake: "off",
  keep_awake_on_battery: false,
};

const isProvider = (p: unknown): boolean => p === undefined || (WORKER_PROVIDERS as readonly unknown[]).includes(p);

function onlyProviderKeys<T>(m: Partial<Record<string, T>> | undefined): Partial<Record<string, T>> | undefined {
  if (!m) return m;
  return Object.fromEntries(Object.entries(m).filter(([p]) => isProvider(p)));
}

function cleanSettings(s: Settings): Settings {
  const out = { ...s };
  if (out.worker_homes) out.worker_homes = onlyProviderKeys(out.worker_homes) as Settings["worker_homes"];
  return out;
}

export interface SnapshotExtras {
  owner?: TailnetOwner;
  devices?: TailnetDevice[];
  githubAccounts?: GithubAccount[];
  postMerges?: PostMergeReport[];
  hostStatus?: MachineHostStatus;
  factoryStates?: FactoryLoopState[];
}

/** Non-revoked tokens by device name. Hashes are left out. */
export function pairedDevices(store: Store): PairedDevice[] {
  return store
    .listTokens()
    .filter((t) => t.revoked_at === null)
    .map((t) => ({ device: t.device, created_at: t.created_at }));
}

export function buildSnapshot(
  store: Store,
  machine: MachineInfo,
  workerClis?: () => WorkerCliStatus[],
  peers: TailnetPeerInfo[] = [],
  githubLogin?: string,
  tools?: () => ToolStatus[],
  readiness?: () => ReadinessCheck[],
  keepAwake?: () => KeepAwakeState | undefined,
  machineStatus?: () => MachineStatus | undefined,
  extras: SnapshotExtras = {},
): SnapshotFrame {
  const workspaces = store.list<Workspace>("workspaces").map((w) => {
    const repos = store.list<Repo>("repos", w.id);
    return { ...w, repos: repos.length > 0 ? repos : (w.repos ?? []) };
  });
  const prReviews = store.list<PrReviewSignal>("pr_reviews");
  const factoryRuns = store.list<FactoryRun>("factory_runs");
  return {
    type: "snapshot",
    machine: {
      id: machine.id,
      name: machine.name,
      ...(machine.model ? { model: machine.model } : {}),
      version: machine.version,
      ...(machine.host ? { host: machine.host } : {}),
      ...(machine.started_at ? { started_at: machine.started_at } : {}),
      ...(machine.tailnet ? { tailnet: machine.tailnet } : {}),
      ...(machine.workspace_root ? { workspace_root: machine.workspace_root } : {}),
    },
    workspaces,
    settings: cleanSettings({ ...DEFAULT_SETTINGS, ...(store.get<Partial<Settings>>("settings", "global") ?? {}) }),
    ...(workerClis ? { worker_clis: workerClis() } : {}),
    ...(tools ? { tools: tools() } : {}),
    ...(readiness && readiness().length > 0 ? { readiness: readiness() } : {}),
    ...(keepAwake?.() ? { keep_awake: keepAwake() } : {}),
    ...(machineStatus?.() ? { machine_status: machineStatus() } : {}),
    ...(extras.hostStatus ? { host_status: extras.hostStatus } : {}),
    ...(githubLogin ? { github_login: githubLogin } : {}),
    ...(extras.githubAccounts ? { github_accounts: extras.githubAccounts } : {}),
    peers,
    ...(extras.owner ? { owner: extras.owner } : {}),
    ...(extras.devices ? { devices: extras.devices } : {}),
    paired: pairedDevices(store),
    ...(prReviews.length > 0 ? { pr_reviews: prReviews } : {}),
    ...(extras.postMerges && extras.postMerges.length > 0 ? { post_merges: extras.postMerges } : {}),
    ...(factoryRuns.length > 0 ? { factory_runs: factoryRuns } : {}),
    ...(extras.factoryStates && extras.factoryStates.length > 0 ? { factory_states: extras.factoryStates } : {}),
  };
}
