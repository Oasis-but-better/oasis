// Composition root for the Oasis daemon (workspace setup manager & agent hub).

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  KeepAwakeState, MachineStatus, PlanLimit, ReadinessCheck, Settings, ToolStatus, WorkerCliStatus, WorkerProvider,
} from "../contract/index.ts";
import { ACTIVE_PROVIDERS } from "../contract/index.ts";
import { createBus, systemClock, type BusTopics, type Clock } from "../core/index.ts";
import type { Bus } from "../core/index.ts";
import type { Runner as GhRunner } from "../github/exec.ts";
import { SETTINGS_ID, createHandoffHandlers, createRepoAndPrHandlers, execRunner, GitHub, RepoReader } from "../github/index.ts";
import { createServer, createTailnet, type MachineInfo, type OasisServer, type Tailnet } from "../server/index.ts";
import { Store } from "../store/index.ts";
import { binResolver, createAdapters, mcpLaunchCommand, Runner as AgentRunner, type RunnerOptions, type Spawner } from "../agents/index.ts";
import { BlobStore, createInboxHandlers, createInboxReader, InboxStore } from "../inbox/index.ts";
import { TerminalManager, nodePtySpawner, type PtySpawner } from "../terminal/index.ts";
import { FileReader, WorkspaceManager, createWorkspaceHandlers, healMovedWorkspaces } from "../workspace/index.ts";
import { resolvePaths } from "../cli/paths.ts";
import type { Runner } from "../cli/runner.ts";
import { agyUsageReader, claudeUsageReader, codexUsageReader } from "./claudeUsage.ts";
import { resolveCli, type AppFs } from "./desktopApps.ts";
import { createGithubAuth } from "./githubAuth.ts";
import { createGithubLogin } from "./githubLogin.ts";
import { createOpenAppHandler } from "./openApp.ts";
import { KeepAwake, realSpawner, type AwakeSpawner } from "./keepAwake.ts";
import { readMachineStatus, STATUS_EVERY_MS } from "./machineStatus.ts";
import { runReadiness, setupChecks } from "./readiness.ts";
import { hideTailnetEmails } from "./demo.ts";
import { LIMITS_EVERY_MS, Refresher, createRefreshHandler, startEvery } from "./refresh.ts";
import { createGithubAuthHandlers, createMachineHandlers, createReader, createSettingsHandlers, wrapCreateReplies } from "./handlers.ts";
import { probeTools } from "./toolStatus.ts";
import { probeWorkerClis } from "./workerStatus.ts";
import { workerHome, workerHomeEnv } from "./workerHomes.ts";

/** Demo mode (`scripts/dev-daemon.sh run --demo`): email addresses are hidden, all checks read ok. */
const DEMO = Boolean(process.env.OASIS_DEMO_ASSETS);

export interface DaemonOptions {
  dataDir: string;
  workspacesRoot: string;
  machine: MachineInfo;
  port?: number;
  clock?: Clock;
  gh?: GhRunner;
  tailnet?: Tailnet;
  cliRunner?: Runner;
  awakeSpawner?: AwakeSpawner;
  plistPath?: string;
  userHome?: string;
  skillsReady?: () => boolean;
  /** Where to look for the vendors' desktop apps and their CLIs; the real disk by default. */
  appFs?: AppFs;
  limitsEveryMs?: number;
  /** The daemon log. */
  log?: (line: string) => void;
  ptySpawner?: PtySpawner;
  /** Both agents are the fake one (`OASIS_FAKE_AGENTS=1`). */
  fakeAgents?: boolean;
  /** Antigravity model id (`OASIS_AGY_MODEL`); default `gemini-4-hydrogen-medium`. */
  agyModel?: string;
  /** The dev daemon: loopback only, no tailnet listener, its own agy MCP name. */
  dev?: boolean;
  agentSpawner?: Spawner;
  agentOptions?: RunnerOptions;
  /** How an agent starts `oasis mcp-mail`. Default: this install's own main file. */
  mcpCommand?: { command: string; args: string[] };
}

export interface Daemon {
  readonly host: string;
  readonly port: number;
  readonly store: Store;
  readonly bus: Bus<BusTopics>;
  readonly server: OasisServer;
  readonly inbox: InboxStore;
  readonly agents: AgentRunner;
  close(): Promise<void>;
}

const limitKey = (l: PlanLimit): string => `${l.provider}:${l.group ?? ""}`;

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const clock = opts.clock ?? systemClock;
  const userHome = opts.userHome ?? homedir();
  const store = new Store({ dataDir: opts.dataDir, clock });
  const bus = createBus<BusTopics>();
  const stops: (() => void)[] = [];
  const closers: (() => Promise<unknown>)[] = [];

  try {
    const gh = new GitHub(opts.gh ?? execRunner("gh"));
    const workspaces = new WorkspaceManager(gh, opts.workspacesRoot, userHome);
    healMovedWorkspaces(store, bus, workspaces.root);
    const settingsNow = () => store.get<Partial<Settings>>("settings", SETTINGS_ID);

    let workerClis: WorkerCliStatus[] = [];
    let tools: ToolStatus[] = [];
    let githubLoginRef: { get(): string | undefined } | undefined;
    let afterCliProbe: () => void = () => {};
    let firstCliProbe: Promise<void> = Promise.resolve();

    // Drops readings labelled with a previous account. Unlabelled readings stay: they show their own read_at.
    const forgetOtherAccounts = (provider: WorkerProvider, email: string) => {
      for (const l of store.list<PlanLimit>("limits")) {
        if (l.provider !== provider || !l.account || l.account === email) continue;
        store.remove("limits", limitKey(l));
        bus.emit("state", { entity: "plan_limit", id: limitKey(l), value: null });
      }
    };

    const refreshLimits = async (): Promise<void> => {
      const run = opts.cliRunner;
      if (!run) return;
      // Without the accounts, the reading at start would stay unlabelled until the next one.
      await firstCliProbe;
      const claudeReader = claudeUsageReader(run, () => clock.now(), () => {
        const e = workerHomeEnv(settingsNow(), "claude-code", opts.userHome);
        return Object.keys(e).length ? { ...process.env, ...e } : undefined;
      }, async () => (await resolveCli(run, "claude-code", "claude", opts.appFs, userHome)).bin);
      const agyReader = agyUsageReader(run, () => clock.now());
      const codexReader = codexUsageReader(() => clock.now(), () => workerHome(settingsNow(), "codex", opts.userHome) ?? join(opts.userHome ?? homedir(), ".codex"));

      const batches = await Promise.all([
        claudeReader.read().catch(() => []),
        agyReader.read().catch(() => []),
        codexReader.read().catch(() => []),
      ]);
      // Account labels: Claude's reading is taken now under the current sign-in, so it is labelled with it.
      // Codex's reading comes from a session log that may predate an account switch, so it is labelled only
      // when its own timestamp is not older than the sign-in file (auth.json); otherwise it stays unlabelled.
      // Antigravity status carries no email: never labelled.
      const codexAuth = join(workerHome(settingsNow(), "codex", opts.userHome) ?? join(opts.userHome ?? homedir(), ".codex"), "auth.json");
      const codexSince = (() => { try { return statSync(codexAuth).mtimeMs; } catch { return Number.POSITIVE_INFINITY; } })();
      for (const raw of batches.flat()) {
        // Demo mode: calm, made-up usage instead of the owner's real numbers.
        if (DEMO) raw.windows = raw.windows.map((w) => ({ ...w, used: raw.provider === "claude-code" ? (w.window.startsWith("5") ? 0.36 : 0.17) : w.window.startsWith("5") ? 0.12 : 0.05 }));
        const labelled = raw.provider === "claude-code" || (raw.provider === "codex" && Date.parse(raw.read_at) >= codexSince);
        const email = labelled ? workerClis.find((c) => c.provider === raw.provider && c.signed_in)?.email : undefined;
        if (email) forgetOtherAccounts(raw.provider, email);
        const l: PlanLimit = email ? { ...raw, account: email } : raw;
        const k = limitKey(l);
        const cur = store.get<PlanLimit>("limits", k);
        if (JSON.stringify(cur) === JSON.stringify(l)) continue;
        store.upsert("limits", k, l);
        bus.emit("state", { entity: "plan_limit", id: k, value: l });
      }
    };

    const checkClis = async (): Promise<void> => {
      if (!opts.cliRunner) return;
      const dirs: Partial<Record<WorkerProvider, string>> = {};
      for (const p of ACTIVE_PROVIDERS) {
        const d = workerHome(settingsNow(), p, opts.userHome);
        if (d) dirs[p] = d;
      }
      const probed = await probeWorkerClis(opts.cliRunner, clock.now(), opts.userHome, dirs, ACTIVE_PROVIDERS, opts.appFs);
      // Demo mode (`dev-daemon.sh run --demo`): no account email or name leaves this daemon.
      const next: WorkerCliStatus[] = DEMO ? probed.map(({ email: _e, ...c }) => ({ ...c, ...(c.account?.includes("@") ? { account: "Claude account" } : {}) })) : probed;
      for (const s of next) {
        const old = workerClis.find((o) => o.provider === s.provider);
        const key = (x: WorkerCliStatus) => JSON.stringify({ ...x, checked_at: "" });
        if (!old || key(old) !== key(s)) bus.emit("state", { entity: "worker_cli", id: s.provider, value: s });
      }
      workerClis = next;
      for (const c of next) if (c.signed_in && c.email) forgetOtherAccounts(c.provider, c.email);
      const nextTools = await probeTools(opts.cliRunner, clock.now());
      for (const t of nextTools) {
        const old = tools.find((o) => o.name === t.name);
        const key = (x: ToolStatus) => JSON.stringify({ ...x, checked_at: "" });
        if (!old || key(old) !== key(t)) bus.emit("state", { entity: "tool", id: t.name, value: t });
      }
      tools = nextTools;
      afterCliProbe();
    };

    let homesKey = JSON.stringify(settingsNow()?.worker_homes ?? {});
    stops.push(bus.on("state", (f) => {
      if (f.entity !== "setting") return;
      const k = JSON.stringify((f.value as Partial<Settings> | null)?.worker_homes ?? {});
      if (k === homesKey) return;
      homesKey = k;
      void checkClis().catch(() => undefined);
    }));

    const repos = new RepoReader({ store, gh, clock });

    let awake: KeepAwake | undefined;
    let machineStatus: MachineStatus | undefined;
    let readiness: ReadinessCheck[] = [];
    let readinessBusy = false;
    let readinessAgain = false;
    const checkReadiness = async (): Promise<void> => {
      if (!opts.cliRunner) return;
      if (readinessBusy) { readinessAgain = true; return; }
      readinessBusy = true;
      try {
        const next = await runReadiness({
          runner: opts.cliRunner,
          awakeHeld: () => awake?.state.held ?? false,
          ...(opts.skillsReady ? { skillsReady: opts.skillsReady } : {}),
          setup: () => setupChecks({
            tools,
            clis: workerClis,
            ...(githubLoginRef?.get() ? { githubLogin: githubLoginRef.get()! } : {}),
            vendors: ACTIVE_PROVIDERS,
          }),
          autostart: () => existsSync(opts.plistPath ?? resolvePaths({ ...process.env, ...(opts.userHome ? { OASIS_USER_HOME: opts.userHome } : {}) }).plist),
        });
        if (DEMO) for (const c of next) { c.status = "ok"; delete c.hint; if (c.detail.startsWith("Off") || c.detail.includes("not")) c.detail = "On"; }
        if (JSON.stringify(next) !== JSON.stringify(readiness)) {
          readiness = next;
          bus.emit("state", { entity: "readiness", id: "global", value: { checks: next } });
        }
      } finally {
        readinessBusy = false;
        if (readinessAgain) { readinessAgain = false; void checkReadiness().catch(() => undefined); }
      }
    };

    const readStatus = async (): Promise<void> => {
      if (!opts.cliRunner) return;
      machineStatus = await readMachineStatus(opts.cliRunner, clock.now(), userHome);
      bus.emit("state", { entity: "machine_status", id: "global", value: machineStatus });
    };

    const refresher = new Refresher({
      limits: refreshLimits,
      worker_clis: checkClis,
      tools: checkClis,
      readiness: async () => {
        await awake?.pollBattery(true);
        awake?.evaluate();
        await checkReadiness();
      },
      repos: async () => repos.clear(),
      machine: readStatus,
    }, clock);

    const githubLogin = opts.cliRunner
      ? createGithubLogin(opts.cliRunner, clock, (login) => bus.emit("state", { entity: "github_login", id: "global", value: login ?? null }), (accounts) => bus.emit("state", { entity: "github_accounts", id: "global", value: accounts }))
      : undefined;
    githubLoginRef = githubLogin;

    const all = wrapCreateReplies([
      ...createWorkspaceHandlers({ manager: workspaces }),
      ...createRepoAndPrHandlers({ gh, repos, clock }),
      ...createSettingsHandlers(),
      ...(opts.cliRunner ? createMachineHandlers(opts.cliRunner) : []),
      ...(opts.cliRunner && githubLogin
        ? createGithubAuthHandlers(createGithubAuth({ runner: opts.cliRunner, github: githubLogin }))
        : []),
      ...(opts.cliRunner ? [createOpenAppHandler({ run: opts.cliRunner, ...(opts.appFs ? { fs: opts.appFs } : {}), home: userHome })] : []),
      createRefreshHandler(refresher),
    ]);

    if (opts.cliRunner || opts.awakeSpawner) {
      awake = new KeepAwake({
        spawner: opts.awakeSpawner ?? realSpawner,
        runner: opts.cliRunner ?? { run: async () => ({ code: 1, stdout: "", stderr: "" }) },
        clock,
        pid: process.pid,
        mode: () => settingsNow()?.keep_awake ?? "always",
        onBattery: () => settingsNow()?.keep_awake_on_battery === true,
        until: () => settingsNow()?.keep_awake_until,
        onChange: (v: KeepAwakeState) => {
          bus.emit("state", { entity: "keep_awake", id: "global", value: v });
          void checkReadiness().catch(() => undefined);
        },
      });
      stops.push(awake.start());
      closers.push(async () => awake?.stop());
      stops.push(bus.on("state", (f) => {
        if (f.entity === "setting") awake?.evaluate();
      }));
    }

    void checkReadiness().catch(() => undefined);
    afterCliProbe = () => void checkReadiness().catch(() => undefined);
    stops.push(bus.on("state", (f) => {
      if (f.entity === "setting") void checkReadiness().catch(() => undefined);
    }));

    if (opts.cliRunner) {
      firstCliProbe = checkClis().catch(() => undefined);
      const timer = setInterval(() => void checkClis().catch(() => undefined), 15 * 60_000);
      stops.push(() => clearInterval(timer));
    }

    void githubLogin?.refresh().then(() => afterCliProbe());

    const machine: MachineInfo = {
      ...opts.machine,
      workspace_root: workspaces.root,
    };

    const terminal = new TerminalManager({
      store,
      clock,
      spawn: opts.ptySpawner ?? nodePtySpawner(),
      ...(opts.log ? { log: opts.log } : {}),
    });
    closers.unshift(() => terminal.shutdown());

    const inbox = new InboxStore(store, clock, bus);
    const blobs = new BlobStore(store.dataDir);
    const adapters = createAdapters({ fake: opts.fakeAgents === true, dev: opts.dev === true, ...(opts.agyModel ? { agyModel: opts.agyModel } : {}), ...(opts.cliRunner ? { run: opts.cliRunner } : {}) });
    let serverRef: OasisServer | undefined;
    let listenPort = opts.port ?? 7878;
    const agents = new AgentRunner({
      store, inbox, bus, clock, adapters,
      resolveBin: binResolver({ fake: opts.fakeAgents === true, ...(opts.cliRunner ? { run: opts.cliRunner } : {}), ...(opts.appFs ? { appFs: opts.appFs } : {}), userHome }),
      url: () => `ws://127.0.0.1:${listenPort}`,
      mcpCommand: opts.mcpCommand ?? mcpLaunchCommand(),
      dropToken: (h) => serverRef?.dropToken(h),
      ...(opts.agentSpawner ? { spawner: opts.agentSpawner } : {}),
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.agentOptions ? { options: opts.agentOptions } : {}),
    });
    agents.recover();
    blobs.pruneUnreferenced(inbox.referencedBlobs(), undefined, clock.now().getTime());
    all.push(...createInboxHandlers({
      inbox, blobs, runner: agents,
      installed: (a) => opts.fakeAgents === true || workerClis.find((c) => c.provider === a)?.installed === true,
    }));

    all.push(...createHandoffHandlers({ runActive: (w) => inbox.hasActiveRun(w), machine: () => opts.machine, clock }));

    const server = createServer({
      store,
      bus,
      clock,
      machine,
      port: opts.port ?? 7878,
      // The dev daemon reads the tailnet identity but never binds a tailnet listener.
      ...(opts.tailnet ? { tailnet: DEMO ? hideTailnetEmails(opts.tailnet) : opts.tailnet } : opts.cliRunner ? { tailnet: ((t) => (DEMO ? hideTailnetEmails(t) : t))(createTailnet({ runner: opts.cliRunner, port: opts.port && opts.port > 0 ? opts.port : 7878 })) } : {}),
      ...(opts.dev ? { tailnetListen: false } : {}),
      handlers: all,
      reader: createReader({
        store,
        gh,
        repos,
        clock,
        workspaces,
        files: new FileReader({ store, clock, userHome }),
        inbox: createInboxReader({ inbox, blobs, store, resumeCommand: (a, session, folder) => adapters[a].resumeCommand?.(session, folder) }),
        ...(githubLogin ? { githubLogin: githubLogin.get } : {}),
      }),
      workerClis: () => workerClis,
      tools: () => tools,
      readiness: () => readiness,
      keepAwake: () => awake?.state,
      machineStatus: () => machineStatus,
      threads: () => inbox.snapshotThreads(),
      terminal,
      ...(githubLogin ? { githubLogin: githubLogin.get, githubAccounts: githubLogin.accounts } : {}),
    });

    if (opts.cliRunner) {
      void readStatus().catch(() => undefined);
      stops.push(startEvery(() => void readStatus().catch(() => undefined), STATUS_EVERY_MS));
    }

    serverRef = server;
    const { host, port } = await server.listen();
    listenPort = port;
    // The terminals end first, so their exit frames still reach the phone. Then the agents (their notes still reach it too).
    closers.splice(1, 0, () => agents.shutdown(), () => server.close());
    if (opts.cliRunner) void refresher.run(["limits"]).catch(() => undefined);
    stops.push(startEvery(() => void refresher.run(["limits"]), opts.limitsEveryMs ?? LIMITS_EVERY_MS));

    return {
      host,
      port,
      store,
      bus,
      server,
      inbox,
      agents,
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
