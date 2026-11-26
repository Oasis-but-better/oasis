// The composition root: opens the store and wires every stream into one running daemon.
// `startDaemon` is what `oasis start --foreground` runs; tests call it with fakes for every outside seam.

import { join } from "node:path";
import { claudeUsageReader } from "../workers/claudeUsage.ts";
import { CommandRefused } from "../core/refusal.ts";
import { BalancePoller, LeadAgent, type RetryOptions } from "../agent/index.ts";
import { LeadMcpHost } from "../agent/mcp.ts";
import { VendorLead } from "../agent/vendorLead.ts";
import { ACTIVE_PROVIDERS, AGENT_COMMANDS, WORKER_PROVIDERS, isActiveProvider, type KeepAwakeState, type LeadCatalogProvider, type ReadinessCheck, type Task, type ToolStatus, type WorkerCliStatus, type LogEvent, type Plan, type Settings, type UsageSummary, type WorkerProvider, type Workspace } from "../contract/index.ts";
import { createBus } from "../core/bus.ts";
import { systemClock } from "../core/clock.ts";
import type { Bus, BusTopics, Clock, LeadTool } from "../core/index.ts";
import { DictationSession, KeyPool } from "../dictation/index.ts";
import type { FetchLike } from "../dictation/index.ts";
import { GitHub, RepoReader, createPrHandlers, execRunner, startPrSync, syncPrs, type Runner } from "../github/index.ts";
import { createServer, createTailnet, type DictationHost, type MachineInfo, type OasisServer, type Tailnet } from "../server/index.ts";
import { PushService, createPushHandlers, http2Transport, type ApnsTransport } from "../push/index.ts";
import { Store } from "../store/index.ts";
import { createLeadTools, type BrowserLauncher } from "../tools/index.ts";
import { createEnvHandlers, createRunHost, EnvService, leadKey as leadTokenKey, ProfileRunner, taskKey, TaskTokens, valueForms } from "../env/index.ts";
import {
  ACP_AGENTS, AcpRuntime, AntigravityAdapter, ChoiceAdapter, ClaudeAdapter, ClaudeSdkRuntime, CodexAdapter, CodexAppServerRuntime,
  RuntimeAdapter, WorkerManager, createWorkerHandlers, createWorkerService, detectAppServer, findOnPath, spawnRunner,
  type ProcessRunner, type WorkerRunAdapter,
} from "../workers/index.ts";
import type { AgentRuntime } from "../workers/runtime.ts";
import { workerCapabilities } from "../workers/capabilities.ts";
import { FileReader, WorkspaceManager, createWorkspaceHandlers } from "../workspace/index.ts";
import { nextReset } from "../workers/scheduler.ts";
import { codexHome, workerHome, workerHomeEnv } from "../workers/homes.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { createLeadHandlers, createReader, createUnimplemented, dedupEvents, forwardEvents, planKey } from "./handlers.ts";
import { apiKeyOnly, keychainCredentialStore } from "./credentials.ts";
import { migrateLegacyKeys, vaultKeySource, type KeySource } from "./keys.ts";
import { createMemoryVault, openVault, type Vault } from "./vault.ts";
import { PUSH_KEY_ACCOUNT } from "../push/index.ts";
import { createGithubLogin } from "./githubLogin.ts";
import { piAiCatalog, piAiProviders, type ProviderResolver } from "./provider.ts";
import { buildLeadCatalog, defaultLeadProvider, mergeLeadCatalogs, vendorLeadCatalog } from "./catalog.ts";
import { probeWorkerClis } from "./workerStatus.ts";
import { probeTools } from "./toolStatus.ts";
import { weekStats } from "./stats.ts";
import { KeepAwake, realSpawner, type AwakeSpawner } from "./keepAwake.ts";
import { runReadiness, setupChecks } from "./readiness.ts";
import { existsSync } from "node:fs";
import { resolvePaths } from "../cli/paths.ts";
import type { Runner as CliRunner } from "../cli/runner.ts";
import { usageSummary } from "./usage.ts";
import { LIMITS_EVERY_MS, Refresher, createRefreshHandler, startEvery } from "./refresh.ts";

export interface DaemonOptions {
  /** Store directory: oasis.db, blobs, attachments. */
  dataDir: string;
  /** Where Oasis-made workspace folders live (`~/Oasis`). */
  workspacesRoot: string;
  machine: MachineInfo;
  /** Tailscale identity for the tailnet listener. Default: real Tailscale when `cliRunner` is set, else none. */
  tailnet?: Tailnet;
  /** Default 7878; 0 picks a free port. */
  port?: number;
  /** The legacy Keychain source: its items move into the vault on start. Used directly only when no vault is open (tests). */
  keys: KeySource;
  /** The vault. Default: opened at start (`oasis-vault`, else the Keychain fallback) when `cliRunner` is set, else none. */
  vault?: Vault;
  /** `oasis-vault` binary. Default `<dataDir>/../bin/oasis-vault`. */
  vaultHelperPath?: string;
  /**
   * The vault the caller already opened (`runDaemon` does, first thing, before any child process exists). Treated like
   * the one opened here: a memory-only result keeps reading the Keychain.
   */
  openedVault?: Vault;
  clock?: Clock;
  /** The lead's model per provider id. Default: pi-ai's catalog. */
  providers?: ProviderResolver;
  /** Replace vendor adapters (tests pass the fake worker CLI). Others stay real. */
  adapters?: Partial<Record<WorkerProvider, WorkerRunAdapter>>;
  /** `gh` runner. Default: the real `gh`. */
  gh?: Runner;
  /** Runs checks and "Allow once" commands. Default: real processes. */
  run?: ProcessRunner;
  /** The dedicated Chrome. Omit to leave the browser tools out. */
  browser?: BrowserLauncher;
  /** Dictation's HTTP client. Default: global fetch. */
  fetch?: FetchLike;
  /** Poll the DeepSeek balance with this fetch. Omit to skip the poller. */
  balanceFetch?: typeof globalThis.fetch;
  /** Checks each worker CLI's install, sign-in and plan with this runner (at start, then every 15 minutes). Omit to skip. */
  cliRunner?: CliRunner;
  /** How often plan limits are re-read. Default 10 minutes. */
  limitsEveryMs?: number;
  retry?: RetryOptions;
  /** Sends to APNs. Default: HTTP/2 to Apple. Tests pass a fake; push is off until the user sets a key and turns it on. */
  apns?: ApnsTransport;
  /** Runs `oasis run` profiles. Default: real processes. Tests pass a fake. */
  envRunner?: ProcessRunner;
  /** Start the idle-compaction sweep (once a minute). Default true. */
  idleTimer?: boolean;
  /** The user's home, for `~/` in `worker_homes`. Default the OS home. */
  userHome?: string;
  /** Keep-awake: how `caffeinate` is spawned. Without it (and without `cliRunner`) the daemon holds no assertion. */
  awakeSpawner?: AwakeSpawner;
  /** The LaunchAgent plist the readiness check looks for. Default: the real path under `userHome`. */
  plistPath?: string;
  /** Whether `~/.agents/skills` has the playbooks and the lead's rules (agent-kit). Omitted: no skills readiness check. */
  skillsReady?: () => boolean;
  /** Replace the vendor runtimes a lead runs on (tests pass a fake). Others stay real. */
  leadRuntimes?: Partial<Record<WorkerProvider, AgentRuntime>>;
}

export interface Daemon {
  readonly host: string;
  readonly port: number;
  readonly store: Store;
  readonly bus: Bus;
  readonly server: OasisServer;
  readonly manager: WorkerManager;
  /** Secrets at rest: Oasis's own keys (scope `oasis`) and workspace environment values. */
  readonly vault: Vault;
  /** Per-task tokens for `oasis run`. Tests mint one to act as a worker. */
  readonly taskTokens: TaskTokens;
  /** The lead serving a workspace. */
  lead(workspace: string): LeadAgent;
  /** Resolves when no worker run or lead turn is in progress. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const KEY_ACCOUNTS = ["deepseek", "groq"] as const;
const VENDOR_LABEL: Record<WorkerProvider, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", kimi: "Kimi" };

/** The Groq keys in one stored value: split on spaces, commas or newlines, duplicates dropped. */
export function groqKeys(stored: string | undefined | null): { id: string; key: string }[] {
  const keys = [...new Set((stored ?? "").split(/[\s,]+/).filter(Boolean))];
  return keys.map((key, i) => ({ id: `groq.${i + 1}`, key }));
}
const PAUSE_TOOLS = new Set(["oasis.propose_plan"]);

/** `oasis.propose_plan` also records the plan entity, so `plan.start` and `oasis.start_task` have one to find. */
function withPlanRecord(tool: LeadTool, bus: Bus): LeadTool {
  if (!PAUSE_TOOLS.has(tool.name)) return tool;
  return {
    ...tool,
    async run(input, ctx) {
      const r = await tool.run(input, ctx);
      if (!r.ok) return r;
      const o = input as { id: string; tasks: Plan["tasks"] };
      const version = ctx.store.list<Plan>("plans", ctx.workspace).filter((p) => p.id === o.id).reduce((m, p) => Math.max(m, p.version), 0) + 1;
      const plan: Plan = {
        id: o.id, workspace: ctx.workspace, version, started: false,
        tasks: o.tasks.map((t) => ({
          title: t.title, repo: t.repo, ...(t.playbook ? { playbook: t.playbook } : {}), criteria: t.criteria,
          ...(t.check ? { check: t.check } : {}), ...(t.evidence ? { evidence: t.evidence } : {}),
        })),
      };
      ctx.store.transaction((tx) => {
        tx.upsert("plans", planKey(plan.id, version), plan, plan.workspace);
        tx.afterCommit(() => bus.emit("state", { entity: "plan", id: planKey(plan.id, version), value: plan }));
      });
      return r;
    },
  };
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const clock = opts.clock ?? systemClock;
  // The vault holds Oasis's own keys (scope `oasis`) and every workspace's environment values. Opened first: the
  // daemon.pid must already name this process, because `oasis-vault` checks its parent against it.
  const opened = opts.vault ?? opts.openedVault ?? (opts.cliRunner ? await openVault({ dataDir: opts.dataDir, runner: opts.cliRunner, helperPath: opts.vaultHelperPath ?? join(opts.dataDir, "..", "bin", "oasis-vault") }) : undefined);
  const vault = opened ?? createMemoryVault();
  // A vault that could not open its file is memory only: keep reading the Keychain then.
  const useVault = opened !== undefined && (opts.vault !== undefined || opened.protection !== "memory");
  const keys: KeySource = useVault ? vaultKeySource(vault) : opts.keys;
  // Key values are cached so the store can redact them and the balance poller can read them synchronously.
  const keyCache = new Map<string, string>();
  // Every value the daemon holds: the log scrubbers and the store's redaction both use this.
  // The workspace environment (daemon/environment.md): manifests, vault status, per-task tokens and `oasis run`.
  // Set right after the store: the store's redaction reads it, and a write before then has no workspace values yet.
  let envSvc: EnvService | undefined;
  /**
   * Everything the logs must never hold: the lead's keys and every secret vault value (config values are not secret;
   * an unknown name is) in each form it can take in output.
   */
  const secrets = (): string[] => [
    ...keyCache.values(),
    ...(envSvc ? envSvc.secretEntries().map((e) => e.value) : vault.values()).flatMap(valueForms),
  ];
  const store = new Store({ dataDir: opts.dataDir, clock, knownSecrets: secrets });
  const bus = dedupEvents(createBus<BusTopics>());
  envSvc = new EnvService({ store, vault, bus, clock });
  const envService = envSvc;
  const taskTokens = new TaskTokens();
  const profiles = new ProfileRunner({ env: envService, tokens: taskTokens, dataDir: store.dataDir, ...(opts.envRunner ? { runner: opts.envRunner } : {}) });
  /** Where `oasis run` finds the daemon; set once the server listens. */
  let envPort = opts.port ?? 7878;
  const stops: (() => void)[] = [];
  const closers: (() => Promise<unknown>)[] = [];

  try {
    // The chosen lead provider's key is cached too (redaction).
    const chosen = store.get<Partial<Settings>>("settings", SETTINGS_ID)?.agent_provider;
    // Keychain items from before the vault (or saved by `oasis setup`) move in; each is deleted after a verified copy.
    if (useVault) await migrateLegacyKeys(opts.keys, vault, [...KEY_ACCOUNTS, PUSH_KEY_ACCOUNT, ...(chosen ? [chosen] : []), ...Object.keys(store.get<Partial<Settings>>("settings", SETTINGS_ID)?.api_keys ?? {})]);
    for (const a of new Set<string>([...KEY_ACCOUNTS, ...(chosen ? [chosen] : [])])) {
      const k = apiKeyOnly(await keys.get(a));
      if (k) keyCache.set(a, k);
    }

    // A key stored before this daemon recorded key status still shows as set.
    const seeded = store.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
    const apiKeys = { ...(seeded.api_keys ?? {}) };
    for (const a of KEY_ACCOUNTS) if (keyCache.has(a) && !apiKeys[a]) apiKeys[a] = { set: true };
    if (Object.keys(apiKeys).length > Object.keys(seeded.api_keys ?? {}).length) store.upsert("settings", SETTINGS_ID, { ...seeded, api_keys: apiKeys });

    // ---- Workspaces, GitHub, workers ----
    const gh = new GitHub(opts.gh ?? execRunner("gh"));
    const workspaces = new WorkspaceManager(gh, opts.workspacesRoot);
    const rawDir = join(store.dataDir, "worker-raw");
    const run = opts.run ?? spawnRunner;
    const adapterDeps = { run, rawDir, clock, secrets, putBlob: (kind: string, data: string) => store.putBlob(kind, data) };
    const settingsNow = () => store.get<Partial<Settings>>("settings", SETTINGS_ID);
    // Live runtimes (daemon/workers.md, "Runtimes"). Claude: the Agent SDK unless `claude_runtime: "print"`. Codex:
    // app-server when the installed CLI has it (checked once at start), else `codex exec`. ACP agents: only when on PATH.
    const codexSessions = () => join(codexHome(settingsNow(), opts.userHome), "sessions");
    const claudePrint = new ClaudeAdapter(adapterDeps);
    const claudeSdk = new RuntimeAdapter(new ClaudeSdkRuntime({ putBlob: adapterDeps.putBlob, now: () => clock.now() }), adapterDeps);
    const codexExec = new CodexAdapter({ ...adapterDeps, sessionsDir: codexSessions });
    const codexApp = new RuntimeAdapter(new CodexAppServerRuntime({ run, putBlob: adapterDeps.putBlob, now: () => clock.now(), sessionsDir: codexSessions }), adapterDeps);
    let codexHasAppServer = false;
    if (!opts.adapters?.codex && isActiveProvider("codex")) void detectAppServer(run).then((ok) => (codexHasAppServer = ok));
    const adapters: Partial<Record<WorkerProvider, WorkerRunAdapter>> = {
      "claude-code": opts.adapters?.["claude-code"] ?? new ChoiceAdapter("claude-code", () => (settingsNow()?.claude_runtime === "print" ? claudePrint : claudeSdk)),
      codex: opts.adapters?.codex ?? new ChoiceAdapter("codex", () => (codexHasAppServer ? codexApp : codexExec)),
      antigravity: opts.adapters?.antigravity ?? new AntigravityAdapter(adapterDeps),
    };
    for (const p of ["kimi"] as const) {
      const agent = ACP_AGENTS[p];
      if (opts.adapters?.[p]) adapters[p] = opts.adapters[p];
      else if (findOnPath(agent.bin)) adapters[p] = new RuntimeAdapter(new AcpRuntime(agent, { run, putBlob: adapterDeps.putBlob }), adapterDeps);
    }
    // Turned-off vendors run nothing, unless a test hands in its own adapter.
    for (const p of WORKER_PROVIDERS) if (!isActiveProvider(p) && !opts.adapters?.[p]) delete adapters[p];
    /** The worker CLIs as last probed (`checkClis` below). */
    let workerClis: WorkerCliStatus[] = [];
    const manager = new WorkerManager({
      store, bus, gh, clock, run, machine: opts.machine.id,
      // `worker_homes`: each CLI's own config folder (another signed-in account), read at every launch.
      env: (provider) => workerHomeEnv(settingsNow(), provider, opts.userHome),
      // `oasis run` in the worker's shell: its own token, scoped to this workspace and worktree, valid until the task ends.
      taskEnv: (t) => ({
        OASIS_TASK_TOKEN: taskTokens.mint(taskKey(t.id), { workspace: t.workspace, worktree: t.worktree, ...(t.repo ? { repo: t.repo } : {}), task: t.id, kind: "worker" }),
        OASIS_PORT: String(envPort),
      }),
      onTaskEnd: (task) => taskTokens.revoke(taskKey(task)),
      adapters,
      // Claude Code's windows from `claude -p /usage` (no model call), so usage shows without a worker run.
      ...(opts.cliRunner ? { limitReaders: [claudeUsageReader(opts.cliRunner, () => clock.now(), () => {
        const e = workerHomeEnv(settingsNow(), "claude-code", opts.userHome);
        return Object.keys(e).length ? { ...process.env, ...e } : undefined;
      })] } : {}),
      // Limits are per account: a row says which sign-in it was read on (from the last CLI probe).
      accountOf: (provider) => workerClis.find((c) => c.provider === provider && c.signed_in)?.email,
    });
    const service = createWorkerService({ manager, store });
    // An earlier version stored the lead's own Claude plan windows under this id. The lead no longer signs in to a plan.
    store.remove("limits", "lead:claude-code");

    // ---- Command handlers ----
    const leads = new Map<string, LeadAgent>();
    // Vendor leads (daemon/agent-loop.md, "Vendor lead"): a worker CLI runs the lead on its own sign-in, with Oasis's
    // tools over MCP. Each lead gets its own runtime instance, apart from the workers'.
    const mcpHost = new LeadMcpHost(store.dataDir);
    closers.push(() => mcpHost.close());
    const leadRuntime = (p: WorkerProvider): AgentRuntime | undefined => {
      if (opts.leadRuntimes?.[p]) return opts.leadRuntimes[p];
      if (!isActiveProvider(p)) return undefined;
      if (p === "claude-code") return new ClaudeSdkRuntime({ putBlob: adapterDeps.putBlob, now: () => clock.now() });
      if (p === "codex") return codexHasAppServer ? new CodexAppServerRuntime({ run, putBlob: adapterDeps.putBlob, now: () => clock.now(), sessionsDir: codexSessions }) : undefined;
      return findOnPath(ACP_AGENTS[p].bin) ? new AcpRuntime(ACP_AGENTS[p], { run, putBlob: adapterDeps.putBlob }) : undefined;
    };
    const isVendor = (p: string): p is WorkerProvider => (WORKER_PROVIDERS as readonly string[]).includes(p);
    const credentialStore = keychainCredentialStore(keys);
    const providers = opts.providers ?? piAiProviders(credentialStore);
    let leadTools: ReturnType<typeof createLeadTools>;
    const balance = opts.balanceFetch
      ? new BalancePoller({ fetch: opts.balanceFetch, getKey: () => keyCache.get("deepseek"), store, clock })
      : undefined;
    const lead = (workspace: string): LeadAgent => {
      const ws = store.get<Workspace>("workspaces", workspace);
      if (!ws) throw new Error(`unknown workspace: ${workspace}`);
      // The workspace's own model, else the settings' model when it is for the same provider, else the provider's default.
      const settings = store.get<Partial<Settings>>("settings", SETTINGS_ID);
      const model = ws.agent_model ?? (settings?.agent_provider === ws.agent_provider ? settings.agent_model : undefined);
      const leadKey = `${ws.agent_provider}/${model ?? ""}`;
      let l = leads.get(leadKey);
      if (!l && isVendor(ws.agent_provider)) {
        const provider = ws.agent_provider;
        const runtime = leadRuntime(provider);
        if (!runtime) throw new Error(`no lead runtime for ${provider} on this Mac`);
        const vl = new VendorLead({
          store, clock, bus, tools: leadTools.tools, provider, runtime, mcp: mcpHost, ...(model ? { model } : {}),
          rawDir: join(store.dataDir, "lead-raw"), secrets,
          env: (workspace) => ({
            ...workerHomeEnv(settingsNow(), provider, opts.userHome),
            // The lead's own `oasis run` token, scoped to the workspace folder; revoked when its session ends.
            OASIS_TASK_TOKEN: taskTokens.mint(leadTokenKey(workspace), { workspace, worktree: store.get<Workspace>("workspaces", workspace)?.folder ?? "", kind: "lead" }),
            OASIS_PORT: String(envPort),
          }),
          onSessionEnd: (workspace) => taskTokens.revoke(leadTokenKey(workspace)),
          onLimits: (limits) => manager.noteLimits(limits),
          // The vendor lead runs on the CLI's own account: the same plan windows its workers report.
          limitResetAt: () => nextReset(manager.limits(), provider, clock.now())?.toISOString(),
          ...(opts.retry ? { retry: opts.retry } : {}),
          fallback: () => {
            const spec = store.get<Partial<Settings>>("settings", SETTINGS_ID)?.lead_fallback_model;
            const at = spec?.indexOf("/") ?? -1;
            if (!spec || at <= 0) return undefined;
            try {
              return { spec, ...providers(spec.slice(0, at), spec.slice(at + 1)) };
            } catch {
              return undefined;
            }
          },
        });
        closers.push(() => vl.closeAll());
        l = vl;
        leads.set(leadKey, l);
      }
      if (!l) {
        const p = providers(ws.agent_provider, model);
        l = new LeadAgent({
          store, clock, bus, model: p.model, streamFn: p.streamFn, tools: leadTools.tools,
          // Oasis's own agent takes API keys only: usage is always by the token. Subscriptions run in the vendor CLIs.
          getApiKey: async (provider) => apiKeyOnly(await keys.get(provider)),
          // The workspace's own limit, else the settings' limit (`oasis` terminal setup).
          contextLimit: (w) => store.get<Workspace>("workspaces", w)?.context_limit ?? store.get<Partial<Settings>>("settings", SETTINGS_ID)?.context_limit,
          // `compact_model` names another provider/model to write summaries; unresolved: the lead's own.
          summaryModel: (spec) => {
            const at = spec.indexOf("/");
            try {
              return at > 0 ? providers(spec.slice(0, at), spec.slice(at + 1)) : undefined;
            } catch {
              return undefined;
            }
          },
          // `lead_fallback_model`: used at a usage limit instead of waiting for the reset.
          fallback: () => {
            const spec = store.get<Partial<Settings>>("settings", SETTINGS_ID)?.lead_fallback_model;
            const at = spec?.indexOf("/") ?? -1;
            if (!spec || at <= 0) return undefined;
            try {
              return { spec, ...providers(spec.slice(0, at), spec.slice(at + 1)) };
            } catch {
              return undefined;
            }
          },
          ...(opts.retry ? { retry: opts.retry } : {}),
          ...(balance ? { balance } : {}),
        });
        leads.set(leadKey, l);
        if (opts.idleTimer !== false) stops.push(l.startIdleTimer());
      }
      return l;
    };

    // The lead's provider and model choices: pi-ai's catalog plus which providers have a key or sign-in here.
    let catalog: LeadCatalogProvider[] = [];
    let piCatalog: LeadCatalogProvider[] = [];
    const hasLeadRuntime = (p: WorkerProvider): boolean =>
      opts.leadRuntimes?.[p] !== undefined ||
      (isActiveProvider(p) && (p === "claude-code" || (p === "codex" && codexHasAppServer) || (p !== "codex" && findOnPath(ACP_AGENTS[p as "antigravity"].bin) !== undefined)));
    const refreshCatalog = async (): Promise<void> => {
      const vendors = vendorLeadCatalog(workerClis, hasLeadRuntime);
      if (opts.providers && vendors.length === 0) return; // a test resolver has no catalog
      const s = store.get<Partial<Settings>>("settings", SETTINGS_ID);
      const extra = [s?.agent_provider, ...store.list<Workspace>("workspaces").map((w) => w.agent_provider), ...Object.keys(s?.api_keys ?? {})]
        .filter((x): x is string => typeof x === "string" && !isVendor(x));
      if (!opts.providers) piCatalog = await buildLeadCatalog(piAiCatalog(), keys, extra);
      catalog = mergeLeadCatalogs(vendors, piCatalog);
      bus.emit("state", { entity: "lead_catalog", id: "global", value: { providers: catalog } });
      // A new install has no lead chosen: Claude Code when signed in, else whatever is ready (daemon/agent-loop.md, "Vendor lead").
      const cur = store.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
      const pick = cur.agent_provider ? undefined : defaultLeadProvider(catalog);
      if (pick) {
        const next = { ...cur, agent_provider: pick };
        store.upsert("settings", SETTINGS_ID, next);
        bus.emit("state", { entity: "setting", id: SETTINGS_ID, value: next });
      }
    };

    // Worker CLIs: read in the background so a slow CLI never delays the server; each change goes out as a state frame.
    /** Set once readiness checks exist: re-runs them after each CLI probe (the lead check reads a vendor CLI's sign-in). */
    let afterCliProbe: () => void = () => {};
    const checkClis = async (): Promise<void> => {
      if (!opts.cliRunner) return;
      const dirs: Partial<Record<WorkerProvider, string>> = {};
      for (const p of ["claude-code", "codex", "antigravity", "kimi"] as const) {
        const d = workerHome(settingsNow(), p, opts.userHome);
        if (d) dirs[p] = d;
      }
      const next = await probeWorkerClis(opts.cliRunner, clock.now(), opts.userHome, dirs, ACTIVE_PROVIDERS);
      for (const s of next) {
        const old = workerClis.find((o) => o.provider === s.provider);
        const key = (x: WorkerCliStatus) => JSON.stringify({ ...x, checked_at: "" });
        if (!old || key(old) !== key(s)) bus.emit("state", { entity: "worker_cli", id: s.provider, value: s });
      }
      workerClis = next;
      // A CLI signed in to another account: its old plan windows are not this account's (daemon/workers.md, "Plan limits").
      for (const c of next) if (c.signed_in && c.email) manager.forgetOtherAccounts(c.provider, c.email);
      await refreshCatalog().catch(() => undefined);
      // The Mac's dev tools ride the same check.
      const nextTools = await probeTools(opts.cliRunner, clock.now());
      for (const t of nextTools) {
        const old = tools.find((o) => o.name === t.name);
        const key = (x: ToolStatus) => JSON.stringify({ ...x, checked_at: "" });
        if (!old || key(old) !== key(t)) bus.emit("state", { entity: "tool", id: t.name, value: t });
      }
      tools = nextTools;
      afterCliProbe(); // the setup guide reads the CLIs and the tools
    };
    let tools: ToolStatus[] = [];
    let githubLoginRef: { get(): string | undefined } | undefined;

    // A new config folder means another account: read the CLIs again now.
    let homesKey = JSON.stringify(settingsNow()?.worker_homes ?? {});
    stops.push(bus.on("state", (f) => {
      if (f.entity !== "setting") return;
      const k = JSON.stringify((f.value as Partial<Settings> | null)?.worker_homes ?? {});
      if (k === homesKey) return;
      homesKey = k;
      void checkClis().catch(() => undefined);
    }));

    // The Repos tab's reads share one 30 s cache; a `refresh` of kind `repos` drops it.
    const repos = new RepoReader({ store, gh, clock });

    // `refresh` re-reads what must stay current. Real `gh` only for PRs (a test `gh` runner is never polled).
    const refresher = new Refresher({
      limits: () => manager.refreshLimits(),
      worker_clis: async () => {
        await checkClis();
      },
      stats: async () => bus.emit("state", { entity: "stats", id: "week", value: weekStats(store, clock) }),
      readiness: async () => {
        await awake?.pollBattery(true);
        awake?.evaluate();
        await checkReadiness();
      },
      repos: async () => repos.clear(),
      ...(opts.gh ? {} : { prs: () => syncPrs({ store, bus, gh }) }),
      ...(balance ? { balance: () => balance.poll() } : {}),
    }, clock);

    // Push goes out only when set up and on; `server` is created below, so the connection check looks it up late.
    let serverRef: OasisServer | undefined;
    const push = new PushService({
      store, bus, keys: keys, clock, transport: opts.apns ?? http2Transport(), appConnected: () => serverRef?.appConnected ?? false,
    });
    const pool = new KeyPool({ cooldownMinutes: 5, clock });
    const all = forwardEvents(
      [
        ...createWorkspaceHandlers({ manager: workspaces, workers: manager }),
        ...createPrHandlers({ gh, onRebaseConflict: (r) => manager.onRebaseConflict(r) }),
        ...createWorkerHandlers({
          manager,
          guard: (text) => envService.guard(text),
          onApprovalAnswered: (task, text, ok) => {
            const ws = store.get<{ workspace: string }>("tasks", String(task))?.workspace;
            if (ws) void lead(ws).resumeApproval(ws, task, { text, ok }).catch(() => undefined);
          },
        }),
        ...createLeadHandlers({
          store, keys: keys, lead, env: envService,
          // The worker that writes `.oasis/env.yml` after the user approves the lead's proposal.
          startEnvManifest: (workspace, repo, manifest) => {
            const ws = store.get<Workspace>("workspaces", workspace);
            if (!ws) throw new Error(`unknown workspace: ${workspace}`);
            const tasks = store.list<{ id: number; workspace: string; branch: string }>("tasks");
            const id = tasks.reduce((m, t) => Math.max(m, t.id), 0) + 1;
            const base = "oasis/env-manifest";
            const branch = tasks.some((t) => t.workspace === workspace && t.branch === base) ? `${base}-${id}` : base;
            manager.enqueue({
              task: id, workspace, repo, title: "Add .oasis/env.yml (workspace environment manifest)", provider: ws.worker_provider, branch,
              criteria: [".oasis/env.yml exists with exactly the manifest text in the brief", "No file holds a secret value"],
              brief: [
                `Create .oasis/env.yml in this repo with exactly this content. The user approved it. Change nothing else.`,
                "```yaml", manifest.trimEnd(), "```",
                "The file lists names only. Never write a value into it or anywhere else. Do not run any profile.",
              ].join("\n"),
            });
            return id;
          },
          setMaxWorkers: (n) => manager.setMaxWorkers(n),
          keyChanged: (provider, key) => {
            if (key) keyCache.set(provider, key);
            else keyCache.delete(provider);
            void refreshCatalog().catch(() => undefined);
          },
        }),
        ...createEnvHandlers(envService),
        ...createPushHandlers({ keys: keys, changed: () => push.jwt.reset() }),
        createRefreshHandler(refresher),
        ...createUnimplemented(),
      ],
      bus,
    );

    // Agents off (machine manager only): agent and worker commands are refused; everything else works as before.
    const agentsOn = opts.machine.agents !== false;
    if (!agentsOn) {
      const off = new Set<string>(AGENT_COMMANDS);
      for (let i = 0; i < all.length; i++) {
        const h = all[i]!;
        if (off.has(h.cmd)) all[i] = { cmd: h.cmd, apply() { throw new CommandRefused("agents_off"); } } as unknown as typeof h;
      }
    }

    leadTools = createLeadTools({
      workers: service, handlers: all, bus, env: envService, ...(opts.browser ? { browser: opts.browser } : {}),
    });
    leadTools.tools = leadTools.tools.map((t) => withPlanRecord(t, bus));
    closers.push(() => leadTools.closeBrowser());

    // ---- Dictation ----
    const dictation: DictationHost = {
      async start(id, send) {
        // One Keychain entry may hold several Groq keys (space, comma or newline separated); the pool rotates them.
        const groq = groqKeys(await keys.get("groq"));
        if (groq.length === 0) throw new Error("no Groq key stored: set one with apikey.set");
        pool.setKeys(groq);
        const vocabulary = [
          ...store.list<{ name: string }>("workspaces").map((w) => w.name),
          ...store.list<{ id: string }>("repos").map((r) => r.id.split("/").pop() ?? r.id),
          ...store.list<{ title: string }>("tasks").map((t) => t.title),
        ];
        const session = new DictationSession({ id, pool, sink: send, vocabulary, clock, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
        return { push: (pcm) => session.push(pcm), stop: () => session.stop() };
      },
    };

    // ---- Keep awake and readiness (a Mac that runs 24/7) ----
    const openTurns = new Set<string>();
    stops.push(bus.on("event", (e: LogEvent) => {
      if (!e.session.startsWith("agent:")) return;
      if (e.type === "turn_started" || e.type === "tool_result") openTurns.add(e.session);
      else if (e.type === "turn_ended" || e.type === "turn_paused") openTurns.delete(e.session);
    }));
    const working = (): boolean =>
      openTurns.size > 0 || store.list<Task>("tasks").some((t) => t.status.kind === "running" || t.status.kind === "retrying" || t.status.kind === "queued");
    let awake: KeepAwake | undefined;
    let readiness: ReadinessCheck[] = [];
    let readinessBusy = false;
    let readinessAgain = false;
    const checkReadiness = async (): Promise<void> => {
      if (!opts.cliRunner) return;
      if (readinessBusy) { readinessAgain = true; return; } // a change during a read: read once more after it
      readinessBusy = true;
      try {
        const next = await runReadiness({
          runner: opts.cliRunner,
          awakeHeld: () => awake?.state.held ?? false,
          vaultProtection: () => vault.protection,
          ...(opts.skillsReady && agentsOn ? { skillsReady: opts.skillsReady } : {}),
          ...(agentsOn ? {} : { noLead: true }),
          setup: () => setupChecks({ tools, clis: workerClis, ...(githubLoginRef?.get() ? { githubLogin: githubLoginRef.get()! } : {}), vendors: ACTIVE_PROVIDERS }),
          leadCredential: async () => {
            const provider = settingsNow()?.agent_provider ?? "deepseek";
            const cli = workerClis.find((w) => w.provider === provider);
            if ((WORKER_PROVIDERS as readonly string[]).includes(provider)) {
              return { provider, vendor: VENDOR_LABEL[provider as WorkerProvider], present: Boolean(cli?.installed && cli.signed_in) };
            }
            return { provider, present: Boolean(apiKeyOnly(await keys.get(provider))) };
          },
          autostart: () => existsSync(opts.plistPath ?? resolvePaths({ ...process.env, ...(opts.userHome ? { OASIS_USER_HOME: opts.userHome } : {}) }).plist),
        });
        if (JSON.stringify(next) !== JSON.stringify(readiness)) {
          readiness = next;
          bus.emit("state", { entity: "readiness", id: "global", value: { checks: next } });
        }
      } finally {
        readinessBusy = false;
        if (readinessAgain) { readinessAgain = false; void checkReadiness().catch(() => undefined); }
      }
    };
    if (opts.cliRunner || opts.awakeSpawner) {
      awake = new KeepAwake({
        spawner: opts.awakeSpawner ?? realSpawner, runner: opts.cliRunner ?? { run: async () => ({ code: 1, stdout: "", stderr: "" }) }, clock, pid: process.pid,
        mode: () => settingsNow()?.keep_awake ?? "while_working",
        onBattery: () => settingsNow()?.keep_awake_on_battery === true,
        working,
        onChange: (v: KeepAwakeState) => {
          bus.emit("state", { entity: "keep_awake", id: "global", value: v });
          void checkReadiness().catch(() => undefined); // the sleep check depends on the assertion
        },
      });
      stops.push(awake.start());
      closers.push(async () => awake?.stop());
      // A setting change or new work applies at once, not at the next 15 s tick.
      stops.push(bus.on("state", (f) => {
        if (f.entity === "setting" || f.entity === "task") awake?.evaluate();
      }));
      stops.push(bus.on("event", (e: LogEvent) => {
        if (e.session.startsWith("agent:")) awake?.evaluate();
      }));
    }
    void checkReadiness().catch(() => undefined);
    // The workspace-agent check follows the chosen lead and, for a vendor lead, that CLI's sign-in.
    afterCliProbe = () => void checkReadiness().catch(() => undefined);
    afterCliProbe();
    stops.push(bus.on("state", (f) => {
      if (f.entity === "setting") void checkReadiness().catch(() => undefined);
    }));

    // ---- Server ----
    const usage = (): UsageSummary => usageSummary(store, clock);
    await refreshCatalog();
    if (opts.cliRunner) {
      void checkClis().catch(() => undefined);
      const timer = setInterval(() => void checkClis().catch(() => undefined), 15 * 60_000);
      stops.push(() => clearInterval(timer));
    }
    // The first snapshot can go out before `gh` answers: the read sends a `github_login` state when it lands.
    const githubLogin = opts.cliRunner
      ? createGithubLogin(opts.cliRunner, clock, (login) => bus.emit("state", { entity: "github_login", id: "global", value: login ?? null }))
      : undefined;
    githubLoginRef = githubLogin;
    void githubLogin?.refresh().then(() => afterCliProbe());
    const server = createServer({
      store, bus, clock, machine: opts.machine, port: opts.port ?? 7878,
      tailnet: opts.tailnet ?? (opts.cliRunner ? createTailnet({ runner: opts.cliRunner, port: opts.port || 7878 }) : undefined),
      env: () => envService.allStates(),
      taskAuth: (token) => taskTokens.resolve(token),
      runHost: createRunHost({ runner: profiles, env: envService }),
      handlers: all, reader: createReader({ store, gh, repos, files: new FileReader({ store, clock }), runDiff: (t, r) => manager.runDiff(t, r) }), usage, dictation, leadCatalog: () => catalog, workerClis: () => workerClis, workerCaps: () => workerCapabilities(adapters), readiness: () => readiness, keepAwake: () => awake?.state, tools: () => tools, stats: () => weekStats(store, clock),
      ...(githubLogin ? { githubLogin: githubLogin.get } : {}),
    });

    // The lead wakes on a typed message, a worker report, or a merge or close; it also frees its browser tab at turn end.
    stops.push(
      bus.on("event", (e: LogEvent) => {
        if (!e.session.startsWith("agent:")) return;
        const ws = e.session.slice("agent:".length);
        if (e.type === "turn_ended") void leadTools.closeTurn(ws).catch(() => undefined);
        else if (e.type === "user_message" || e.type === "worker_report" || e.type === "user_action") {
          try {
            void lead(ws).notify(ws).catch(() => undefined);
          } catch {
            // an unknown workspace or provider: nothing to wake
          }
        }
      }),
    );

    serverRef = server;
    const { host, port } = await server.listen();
    envPort = port;
    closers.unshift(() => server.close());
    // Services started by `oasis run` stop with the daemon; tokens end with it.
    closers.push(async () => {
      profiles.stopAll();
      taskTokens.revokeAll();
    });
    // A merged PR may have brought a new manifest: the app reads the environment again.
    stops.push(bus.on("state", (f) => {
      const t = f.entity === "task" ? (f.value as { status?: { kind?: string }; workspace?: string } | null) : null;
      if (t?.status?.kind === "merged" && t.workspace) envService.push(t.workspace);
    }));

    // ---- Recovery: close turns a crash left open, requeue workers, resume what a crash cut short ----
    if (agentsOn) manager.recover();
    for (const w of agentsOn ? store.list<Workspace>("workspaces") : []) {
      try {
        // Not awaited: a resumed turn is a model call. The turn closing happens before the first await.
        void lead(w.id).recover({ resume: !w.archived, only: w.id }).catch(() => undefined);
      } catch {
        // no model for this provider yet: the user sees it on the next message
      }
    }
    // After recovery, so tasks a restart marks stuck do not push.
    stops.push(push.start());
    if (balance) stops.push(balance.start());
    // Plan limits otherwise move only when a worker ends: read them every 10 minutes too.
    stops.push(startEvery(() => void refresher.run(["limits"]), opts.limitsEveryMs ?? LIMITS_EVERY_MS));
    // PR descriptions from before Oasis kept them, then GitHub state every minute (only against the real gh).
    try { manager.backfillPrContent(); } catch { /* a missing worktree leaves that PR as it was */ }
    if (!opts.gh) stops.push(startPrSync({ store, bus, gh }));

    return {
      host, port, store, bus, server, manager, vault, taskTokens, lead,
      async idle() {
        await manager.idle();
        for (const w of store.list<{ id: string }>("workspaces")) for (const l of leads.values()) await l.whenIdle(w.id);
        await manager.idle();
      },
      async close() {
        for (const s of stops.splice(0)) s();
        for (const c of closers.splice(0)) await c().catch(() => undefined);
        store.close();
      },
    };
  } catch (e) {
    for (const s of stops.splice(0)) s();
    for (const c of closers.splice(0)) await c().catch(() => undefined);
    store.close();
    throw e;
  }
}
