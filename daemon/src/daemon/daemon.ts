// The composition root: opens the store and wires every stream into one running daemon.
// `startDaemon` is what `oasis start --foreground` runs; tests call it with fakes for every outside seam.

import { join } from "node:path";
import { BalancePoller, LeadAgent, type RetryOptions } from "../agent/index.ts";
import type { LogEvent, Plan, Settings, UsageSummary, WorkerProvider, Workspace } from "../contract/index.ts";
import { createBus } from "../core/bus.ts";
import { systemClock } from "../core/clock.ts";
import type { Bus, BusTopics, Clock, LeadTool } from "../core/index.ts";
import { DictationSession, KeyPool } from "../dictation/index.ts";
import type { FetchLike } from "../dictation/index.ts";
import { GitHub, createPrHandlers, execRunner, type Runner } from "../github/index.ts";
import { createServer, type DictationHost, type MachineInfo, type OasisServer } from "../server/index.ts";
import { Store } from "../store/index.ts";
import { createLeadTools, type BrowserLauncher } from "../tools/index.ts";
import {
  AntigravityAdapter, ClaudeAdapter, CodexAdapter, WorkerManager, createWorkerHandlers, createWorkerService, spawnRunner,
  type ProcessRunner, type WorkerRunAdapter,
} from "../workers/index.ts";
import { WorkspaceManager, createWorkspaceHandlers } from "../workspace/index.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { createLeadHandlers, createReader, createUnimplemented, dedupEvents, forwardEvents, planKey } from "./handlers.ts";
import { apiKeyOnly, keychainCredentialStore } from "./credentials.ts";
import type { KeySource } from "./keys.ts";
import { piAiProviders, type ProviderResolver } from "./provider.ts";
import { usageSummary } from "./usage.ts";

export interface DaemonOptions {
  /** Store directory: oasis.db, blobs, attachments. */
  dataDir: string;
  /** Where Oasis-made workspace folders live (`~/Oasis`). */
  workspacesRoot: string;
  machine: MachineInfo;
  /** Default 7878; 0 picks a free port. */
  port?: number;
  keys: KeySource;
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
  retry?: RetryOptions;
  /** Start the idle-compaction sweep (once a minute). Default true. */
  idleTimer?: boolean;
}

export interface Daemon {
  readonly host: string;
  readonly port: number;
  readonly store: Store;
  readonly bus: Bus;
  readonly server: OasisServer;
  readonly manager: WorkerManager;
  /** The lead serving a workspace. */
  lead(workspace: string): LeadAgent;
  /** Resolves when no worker run or lead turn is in progress. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const KEY_ACCOUNTS = ["deepseek", "groq"] as const;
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
          title: t.title, repo: t.repo, criteria: t.criteria,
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
  // Key values are cached so the store can redact them and the balance poller can read them synchronously.
  const keyCache = new Map<string, string>();
  const store = new Store({ dataDir: opts.dataDir, clock, knownSecrets: () => [...keyCache.values()] });
  const bus = dedupEvents(createBus<BusTopics>());
  const stops: (() => void)[] = [];
  const closers: (() => Promise<unknown>)[] = [];

  try {
    // The chosen lead provider's key is cached too (redaction); an OAuth sign-in is not a raw key.
    const chosen = store.get<Partial<Settings>>("settings", SETTINGS_ID)?.agent_provider;
    for (const a of new Set<string>([...KEY_ACCOUNTS, ...(chosen ? [chosen] : [])])) {
      const k = apiKeyOnly(await opts.keys.get(a));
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
    const adapterDeps = { run, rawDir, clock, secrets: () => [...keyCache.values()], putBlob: (kind: string, data: string) => store.putBlob(kind, data) };
    const manager = new WorkerManager({
      store, bus, gh, clock, run,
      adapters: {
        "claude-code": opts.adapters?.["claude-code"] ?? new ClaudeAdapter(adapterDeps),
        codex: opts.adapters?.codex ?? new CodexAdapter(adapterDeps),
        antigravity: opts.adapters?.antigravity ?? new AntigravityAdapter(adapterDeps),
      },
    });
    const service = createWorkerService({ manager, store });

    // ---- Command handlers ----
    const leads = new Map<string, LeadAgent>();
    const providers = opts.providers ?? piAiProviders(keychainCredentialStore(opts.keys));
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
      if (!l) {
        const p = providers(ws.agent_provider, model);
        l = new LeadAgent({
          store, clock, bus, model: p.model, streamFn: p.streamFn, tools: leadTools.tools,
          // A raw key wins; with an OAuth sign-in stored there is none and pi-ai uses the stored credential.
          getApiKey: async (provider) => apiKeyOnly(await opts.keys.get(provider)),
          // The workspace's own limit, else the settings' limit (`oasis` terminal setup).
          contextLimit: (w) => store.get<Workspace>("workspaces", w)?.context_limit ?? store.get<Partial<Settings>>("settings", SETTINGS_ID)?.context_limit,
          ...(opts.retry ? { retry: opts.retry } : {}),
          ...(balance ? { balance } : {}),
        });
        leads.set(leadKey, l);
        if (opts.idleTimer !== false) stops.push(l.startIdleTimer());
      }
      return l;
    };

    const pool = new KeyPool({ cooldownMinutes: 5, clock });
    const all = forwardEvents(
      [
        ...createWorkspaceHandlers({ manager: workspaces, workers: manager }),
        ...createPrHandlers({ gh, onRebaseConflict: (r) => manager.onRebaseConflict(r) }),
        ...createWorkerHandlers({ manager }),
        ...createLeadHandlers({
          store, keys: opts.keys, lead,
          setMaxWorkers: (n) => manager.setMaxWorkers(n),
          keyChanged: (provider, key) => (key ? keyCache.set(provider, key) : keyCache.delete(provider)),
        }),
        ...createUnimplemented(),
      ],
      bus,
    );

    leadTools = createLeadTools({
      workers: service, handlers: all, bus, ...(opts.browser ? { browser: opts.browser } : {}),
    });
    leadTools.tools = leadTools.tools.map((t) => withPlanRecord(t, bus));
    closers.push(() => leadTools.closeBrowser());

    // ---- Dictation ----
    const dictation: DictationHost = {
      async start(id, send) {
        const key = await opts.keys.get("groq");
        if (!key) throw new Error("no Groq key stored: set one with apikey.set");
        pool.setKeys([{ id: "groq", key }]);
        const vocabulary = [
          ...store.list<{ name: string }>("workspaces").map((w) => w.name),
          ...store.list<{ id: string }>("repos").map((r) => r.id.split("/").pop() ?? r.id),
          ...store.list<{ title: string }>("tasks").map((t) => t.title),
        ];
        const session = new DictationSession({ id, pool, sink: send, vocabulary, clock, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
        return { push: (pcm) => session.push(pcm), stop: () => session.stop() };
      },
    };

    // ---- Server ----
    const usage = (): UsageSummary => usageSummary(store, clock);
    const server = createServer({
      store, bus, clock, machine: opts.machine, port: opts.port ?? 7878,
      handlers: all, reader: createReader({ store, gh }), usage, dictation,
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

    const { host, port } = await server.listen();
    closers.unshift(() => server.close());

    // ---- Recovery: close turns a crash left open, requeue workers, resume what a crash cut short ----
    manager.recover();
    for (const w of store.list<Workspace>("workspaces")) {
      try {
        // Not awaited: a resumed turn is a model call. The turn closing happens before the first await.
        void lead(w.id).recover({ resume: !w.archived, only: w.id }).catch(() => undefined);
      } catch {
        // no model for this provider yet: the user sees it on the next message
      }
    }
    if (balance) stops.push(balance.start());

    return {
      host, port, store, bus, server, manager, lead,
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
