// Composition root for the Oasis daemon: the server the iPhone app connects to.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  PostMergeReport, Repo, Workspace, WorkspaceHostStatus, KeepAwakeState, MachineHostStatus, MachineStatus, ReadinessCheck, Settings, ToolStatus, WorkerCliStatus, WorkerProvider,
} from "../contract/index.ts";
import { ACTIVE_PROVIDERS } from "../contract/index.ts";
import { createBus, systemClock, type BusTopics, type Clock } from "../core/index.ts";
import type { Bus } from "../core/index.ts";
import { FactoryRunner, createFactoryHandlers } from "../factory/index.ts";
import type { Runner as GhRunner } from "../github/exec.ts";
import { SETTINGS_ID, createRepoAndPrHandlers, execRunner, GitHub, GithubWatcher, RepoReader } from "../github/index.ts";
import { createServer, createTailnet, type MachineInfo, type OasisServer, type Tailnet } from "../server/index.ts";
import { Store } from "../store/index.ts";
import { FileReader, WorkspaceManager, createEnvService, createWorkspaceHandlers, ensureSkillsWorkspace, healMovedWorkspaces, migrateHostSettings, readHostServing, type HostsControl } from "../workspace/index.ts";
import { readConfig, skillsRepoPath } from "../cli/config.ts";
import { allowClaudeAdditionalDir, trustAgyWorkspace, trustClaudeWorkspace } from "../cli/trust.ts";
import { resolvePaths } from "../cli/paths.ts";
import { holdsAwake, readPolicy } from "../cli/power.ts";
import type { Runner } from "../cli/runner.ts";
import { runSkills } from "../cli/skillsCmd.ts";
import type { AppFs } from "./desktopApps.ts";
import { createEnvSummaries } from "./envSummaries.ts";
import { createGithubAuth } from "./githubAuth.ts";
import { createGithubLogin } from "./githubLogin.ts";
import { KeepAwake, realSpawner, type AwakeSpawner } from "./keepAwake.ts";
import { readMachineStatus, STATUS_EVERY_MS } from "./machineStatus.ts";
import { runReadiness, setupChecks } from "./readiness.ts";
import { Refresher, createRefreshHandler, startEvery } from "./refresh.ts";
import { AssetReader } from "../github/asset.ts";
import { createGithubAuthHandlers, createMachineHandlers, createReader, createSettingsHandlers, wrapCreateReplies } from "./handlers.ts";
import { probeTools } from "./toolStatus.ts";
import { probeWorkerClis } from "./workerStatus.ts";
import { workerHome, workerHomeEnv } from "./workerHomes.ts";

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
  /** The daemon log. */
  log?: (line: string) => void;
  /** The agents' remote-control hosts (workspace.create|update|archive|delete set them up). Without it, `hosts` is only stored. */
  hosts?: HostsControl;
  /** The dev daemon: loopback only, no tailnet listener. */
  dev?: boolean;
}

export interface Daemon {
  readonly host: string;
  readonly port: number;
  readonly store: Store;
  readonly bus: Bus<BusTopics>;
  readonly server: OasisServer;
  close(): Promise<void>;
}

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
    migrateHostSettings(store);
    const settingsNow = () => store.get<Partial<Settings>>("settings", SETTINGS_ID);

    let workerClis: WorkerCliStatus[] = [];
    let tools: ToolStatus[] = [];
    let githubLoginRef: { get(): string | undefined } | undefined;
    let afterCliProbe: () => void = () => {};
    let firstCliProbe: Promise<void> = Promise.resolve();

    const checkClis = async (): Promise<void> => {
      if (!opts.cliRunner) return;
      const dirs: Partial<Record<WorkerProvider, string>> = {};
      for (const p of ACTIVE_PROVIDERS) {
        const d = workerHome(settingsNow(), p, opts.userHome);
        if (d) dirs[p] = d;
      }
      const next = await probeWorkerClis(opts.cliRunner, clock.now(), opts.userHome, dirs, ACTIVE_PROVIDERS, opts.appFs);
      for (const s of next) {
        const old = workerClis.find((o) => o.provider === s.provider);
        const key = (x: WorkerCliStatus) => JSON.stringify({ ...x, checked_at: "" });
        if (!old || key(old) !== key(s)) bus.emit("state", { entity: "worker_cli", id: s.provider, value: s });
      }
      workerClis = next;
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

    // Host status: one poll for all workspaces, kept in memory. Snapshots read the cache, never launchctl.
    let hostStatus: Record<string, WorkspaceHostStatus> = {};
    let machineHostStatus: MachineHostStatus | undefined;
    const envSummaries = createEnvSummaries({ store, bus });
    stops.push(() => envSummaries.stop());
    const envService = createEnvService({ store, bus, clock });
    const listWs = () => store.list<Workspace>("workspaces");
    // `on` comes from the stored machine serving flags (a change shows at once); `running` and the rest from the poll.
    const decorate = (base: Workspace): Workspace => {
      const w: Workspace = { ...base, repos: (base.repos ?? []).map((r) => { const e = envSummaries.get(base.id, r.id); return e ? { ...r, env: e } : r; }) };
      if (!opts.hosts) return w;
      const serving = readHostServing(store);
      const c = hostStatus[w.id];
      const claudeOn = serving.claude && !w.archived;
      const agyOn = serving.agy && !w.archived;
      return {
        ...w,
        host_status: {
          claude: { ...(c?.claude ?? { running: false }), on: claudeOn, running: claudeOn && (c?.claude.running ?? false) },
          agy: { ...(c?.agy ?? { running: false }), on: agyOn, running: agyOn && (c?.agy.running ?? false) },
        },
      };
    };
    const readHosts = async (): Promise<void> => {
      if (!opts.hosts) return;
      const next = await opts.hosts.status(listWs(), readHostServing(store));
      const prev = hostStatus;
      const prevMachine = machineHostStatus;
      hostStatus = next.workspaces;
      machineHostStatus = next.machine;
      for (const w of listWs()) {
        if (JSON.stringify(prev[w.id]) !== JSON.stringify(next.workspaces[w.id])) bus.emit("state", { entity: "workspace", id: w.id, value: w });
      }
      if (JSON.stringify(prevMachine) !== JSON.stringify(next.machine)) {
        bus.emit("state", { entity: "host_status", id: "global", value: next.machine });
      }
    };
    // A host takes seconds to print its link: look again after a change.
    const readHostsSoon = (): void => {
      void readHosts().catch(() => undefined);
      for (const ms of [1500, 6000, 15000]) {
        const t = setTimeout(() => void readHosts().catch(() => undefined), ms);
        t.unref();
        stops.push(() => clearTimeout(t));
      }
    };
    const hosts: HostsControl | undefined = opts.hosts && {
      setServing: async (...a) => (await opts.hosts!.setServing(...a), readHostsSoon()),
      syncWorkspace: async (...a) => (await opts.hosts!.syncWorkspace(...a), readHostsSoon()),
      removeWorkspace: async (...a) => (await opts.hosts!.removeWorkspace(...a), readHostsSoon()),
      openSession: (...a) => opts.hosts!.openSession(...a),
      status: (w, s) => opts.hosts!.status(w, s),
    };

    const refresher = new Refresher({
      worker_clis: checkClis,
      tools: checkClis,
      readiness: async () => {
        await awake?.pollBattery(true);
        awake?.evaluate();
        await checkReadiness();
      },
      repos: async () => (repos.clear(), await envSummaries.refresh()),
      machine: async () => {
        await Promise.all([readStatus(), readHosts().catch(() => undefined)]);
      },
    }, clock);

    const githubLogin = opts.cliRunner
      ? createGithubLogin(opts.cliRunner, clock, (login) => bus.emit("state", { entity: "github_login", id: "global", value: login ?? null }), (accounts) => bus.emit("state", { entity: "github_accounts", id: "global", value: accounts }))
      : undefined;
    githubLoginRef = githubLogin;

    const paths = resolvePaths({ ...process.env, ...(opts.userHome ? { OASIS_USER_HOME: opts.userHome } : {}) });
    const skillsDir = skillsRepoPath(paths, readConfig(paths));
    const skillsReg = await ensureSkillsWorkspace(store, skillsDir).catch(() => undefined);
    if (existsSync(skillsDir) && (opts.cliRunner || opts.hosts)) {
      for (const fn of [
        () => trustClaudeWorkspace(paths.claudeJson, skillsDir),
        () => allowClaudeAdditionalDir(paths.claudeSettings, skillsDir),
        () => trustAgyWorkspace(paths.agySettings, skillsDir),
      ]) {
        try { fn(); } catch { /* best-effort */ }
      }
      const serving = readHostServing(store);
      if (skillsReg?.created && opts.hosts && (serving.claude || serving.agy)) {
        await opts.hosts.syncWorkspace(skillsReg.workspace, serving).catch(() => undefined);
      }
    }
    const postMerges = new Map<string, PostMergeReport>();
    const onPostMerge = (report: PostMergeReport) => { postMerges.set(report.id, report); };
    const isSkillsRepo = (repo: Repo): boolean => {
      try {
        const target = skillsRepoPath(paths, readConfig(paths));
        const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
        return real(repo.path) === real(target);
      } catch {
        return false;
      }
    };
    const skillsSync = async (): Promise<{ ok: boolean; error?: string }> => {
      if (!opts.cliRunner) return { ok: false, error: "no cliRunner" };
      const noopIo = { say: () => {}, ask: async () => "", secret: async () => "", confirm: async () => false };
      const res = await runSkills({ runner: opts.cliRunner, paths, env: process.env, io: noopIo }, { quiet: true });
      return { ok: res.code === 0, ...(res.code !== 0 ? { error: res.output || `exit ${res.code}` } : {}) };
    };

    const factory = new FactoryRunner({
      store,
      bus,
      gh,
      clock,
      isSkillsRepo,
      skillsSync,
      onPostMerge,
      ...(opts.log ? { log: opts.log } : {}),
    });
    closers.push(async () => factory.close());

    const all = wrapCreateReplies([
      ...createWorkspaceHandlers({ manager: workspaces, ...(hosts ? { hosts } : {}) }),
      ...createRepoAndPrHandlers({ gh, repos, clock, isSkillsRepo, skillsSync, onPostMerge }),
      ...createSettingsHandlers(hosts),
      ...createFactoryHandlers(factory),
      ...(opts.cliRunner ? createMachineHandlers(opts.cliRunner) : []),
      ...(opts.cliRunner && githubLogin
        ? createGithubAuthHandlers(createGithubAuth({ runner: opts.cliRunner, github: githubLogin }))
        : []),
      createRefreshHandler(refresher),
    ]);

    if (opts.cliRunner || opts.awakeSpawner) {
      awake = new KeepAwake({
        spawner: opts.awakeSpawner ?? realSpawner,
        runner: opts.cliRunner ?? { run: async () => ({ code: 1, stdout: "", stderr: "" }) },
        clock,
        pid: process.pid,
        mode: () => settingsNow()?.keep_awake ?? "off",
        // With a power policy the policy decides: the setting must not override it.
        policyHold: ({ onBattery, percent }) => {
          let policy;
          try {
            policy = readPolicy(resolvePaths({ ...process.env, ...(opts.userHome ? { OASIS_USER_HOME: opts.userHome } : {}) }));
          } catch {
            return undefined; // a damaged file: fall back to the setting
          }
          return policy ? holdsAwake(onBattery, percent, policy) : undefined;
        },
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

    const server = createServer({
      store,
      bus,
      clock,
      machine,
      port: opts.port ?? 7878,
      // The dev daemon reads the tailnet identity but never binds a tailnet listener.
      ...(opts.tailnet ? { tailnet: opts.tailnet } : opts.cliRunner ? { tailnet: createTailnet({ runner: opts.cliRunner, port: opts.port && opts.port > 0 ? opts.port : 7878 }) } : {}),
      ...(opts.dev ? { tailnetListen: false } : {}),
      handlers: all,
      reader: createReader({
        store,
        gh,
        repos,
        clock,
        workspaces,
        files: new FileReader({ store, clock, userHome }),
        env: {
          status: async (a) => {
            const r = await envService.status(a);
            void envSummaries.refresh();
            return r;
          },
        },
        ...(opts.cliRunner ? { assets: new AssetReader({ runner: opts.cliRunner }) } : {}),
        ...(githubLogin ? { githubLogin: githubLogin.get } : {}),
      }),
      env: {
        reveal: (a) => envService.reveal(a),
        set: async (a) => {
          const r = await envService.set(a);
          await envSummaries.refresh();
          return r;
        },
        template: async (a) => {
          const r = await envService.template(a);
          await envSummaries.refresh();
          return r;
        },
      },
      workerClis: () => workerClis,
      tools: () => tools,
      readiness: () => readiness,
      factoryStates: () => factory.listStates(),
      keepAwake: () => awake?.state,
      machineStatus: () => machineStatus,
      hostStatus: () => machineHostStatus ?? (opts.hosts ? {
        claude: { on: readHostServing(store).claude, running: 0, total: listWs().filter((w) => !w.archived).length },
        agy: { on: readHostServing(store).agy, running: false },
      } : undefined),
      decorateWorkspace: decorate,
      postMerges: () => [...postMerges.values()],
      ...(githubLogin ? { githubLogin: githubLogin.get, githubAccounts: githubLogin.accounts } : {}),
    });

    const watcher = new GithubWatcher({
      store,
      bus,
      gh,
      repos,
      clock,
      isSkillsRepo,
      skillsSync,
      getReviewHook: () => { try { return readConfig(paths).reviewHook; } catch { return undefined; } },
      onPostMerge,
      ...(opts.log ? { log: opts.log } : {}),
    });
    void watcher.pollOnce().catch(() => undefined);
    stops.push(watcher.start());

    if (opts.cliRunner) {
      void readStatus().catch(() => undefined);
      stops.push(startEvery(() => void readStatus().catch(() => undefined), STATUS_EVERY_MS));
    }
    void envSummaries.refresh();
    stops.push(startEvery(() => void envSummaries.refresh(), STATUS_EVERY_MS));
    if (opts.hosts) {
      void readHosts().catch(() => undefined);
      stops.push(startEvery(() => void readHosts().catch(() => undefined), STATUS_EVERY_MS));
    }

    const { host, port } = await server.listen();
    // The server closes before the store.
    closers.push(() => server.close());
    if (opts.cliRunner) void refresher.run(["worker_clis"]).catch(() => undefined);

    return {
      host,
      port,
      store,
      bus,
      server,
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
