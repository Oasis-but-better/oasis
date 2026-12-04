// Settings handler and the reader for read commands.

import type { CommandArgs, CommandName, Settings, WorkerProvider, Workspace, WorkspaceInspect } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import type { Clock, CommandContext, CommandHandler } from "../core/index.ts";
import type { Tx } from "../store/index.ts";
import type { GitHub } from "../github/gh.ts";
import type { RepoReader } from "../github/overview.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import type { ReadCommandName, ReadCommandReader } from "../server/index.ts";
import type { Store } from "../store/index.ts";
import type { GithubAuth } from "./githubAuth.ts";
import type { createInboxReader } from "../inbox/handlers.ts";
import type { FileReader } from "../workspace/files.ts";
import type { WorkspaceManager } from "../workspace/manager.ts";

type Ctx = Omit<CommandContext, "tx">;
type AnyHandler = CommandHandler<CommandName, never>;
const CONFIG_DIR_PROVIDERS: readonly WorkerProvider[] = ["claude-code", "codex"];

/** Wrap `workspace.create` so it answers `{ workspace: "<id>" }`. */
export function wrapCreateReplies(handlers: AnyHandler[]): AnyHandler[] {
  return handlers.map((h) => {
    const inner = h as unknown as CommandHandler<CommandName, unknown>;
    return {
      cmd: inner.cmd,
      ...(inner.prepare ? { prepare: inner.prepare.bind(inner) } : {}),
      apply(tx: Tx, args: unknown, prepared: unknown, ctx: Ctx) {
        const out = inner.apply(tx, args as never, prepared, ctx);
        return inner.cmd === "workspace.create" ? { workspace: (out as Workspace).id } : out;
      },
    } as unknown as AnyHandler;
  });
}

export function createSettingsHandlers(): AnyHandler[] {
  const settingsUpdate: CommandHandler<"settings.update", undefined> = {
    cmd: "settings.update",
    apply(tx, args, _p, ctx) {
      const cur = tx.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
      const next: Partial<Settings> = { ...cur };
      if (args.user_name !== undefined) {
        const n = args.user_name.trim().replace(/\s+/g, " ");
        if (n.length > 60) throw new Error("user_name must be 60 characters or fewer");
        if (n) next.user_name = n;
        else delete next.user_name;
      }
      if (args.merge_method !== undefined) next.merge_method = args.merge_method;
      if (args.keep_awake !== undefined) {
        next.keep_awake = args.keep_awake;
        delete next.keep_awake_until;
        if (args.keep_awake === "timed") {
          if (!args.keep_awake_minutes) throw new Error("timed keep awake needs keep_awake_minutes");
          next.keep_awake_until = new Date(ctx.clock.now().getTime() + args.keep_awake_minutes * 60_000).toISOString();
        }
      }
      if (args.keep_awake_on_battery !== undefined) next.keep_awake_on_battery = args.keep_awake_on_battery;
      if (args.delete_branch !== undefined) next.delete_branch = args.delete_branch;
      if (args.worker_homes !== undefined) {
        const homes = { ...(cur.worker_homes ?? {}) };
        for (const [p, dir] of Object.entries(args.worker_homes) as [WorkerProvider, string | null][]) {
          const d = dir?.trim();
          if (!d) delete homes[p];
          else if (!CONFIG_DIR_PROVIDERS.includes(p as WorkerProvider)) throw new Error(`${p} has no config folder setting`);
          else if (!d.startsWith("/") && !d.startsWith("~/")) throw new Error("worker_homes paths must be absolute or start with ~/");
          else homes[p] = d;
        }
        if (Object.keys(homes).length) next.worker_homes = homes;
        else delete next.worker_homes;
      }
      tx.upsert("settings", SETTINGS_ID, next);
      tx.afterCommit(() => ctx.bus.emit("state", { entity: "setting", id: SETTINGS_ID, value: next }));
      return { ok: true };
    },
  };
  return [settingsUpdate] as unknown as AnyHandler[];
}

/** Turns the display off now. `pmset displaysleepnow` needs no admin rights; the Mac stays awake. */
export function createMachineHandlers(runner: Runner): AnyHandler[] {
  const displayOff: CommandHandler<"machine.display_off", undefined> = {
    cmd: "machine.display_off",
    async prepare() {
      const r = await runner.run("pmset", ["displaysleepnow"], { timeoutMs: 5_000 });
      if (r.code !== 0) throw new Error("the display did not turn off");
      return undefined;
    },
    apply: () => ({ ok: true }),
  };
  return [displayOff] as unknown as AnyHandler[];
}

/** The Mac's gh accounts: device-flow login (acks the one-time code and URL), cancel, switch, sign out. */
export function createGithubAuthHandlers(auth: GithubAuth): AnyHandler[] {
  const login: CommandHandler<"github.login", { code: string; url: string }> = {
    cmd: "github.login",
    prepare: () => auth.login(),
    apply: (_tx, _a, p) => p,
  };
  const cancel: CommandHandler<"github.login_cancel", undefined> = {
    cmd: "github.login_cancel",
    async prepare() {
      auth.cancel();
      return undefined;
    },
    apply: () => ({ ok: true }),
  };
  const switchTo: CommandHandler<"github.switch", undefined> = {
    cmd: "github.switch",
    async prepare(args) {
      await auth.switchTo(args.login);
      return undefined;
    },
    apply: () => ({ ok: true }),
  };
  const logout: CommandHandler<"github.logout", undefined> = {
    cmd: "github.logout",
    async prepare(args) {
      await auth.logout(args.login);
      return undefined;
    },
    apply: () => ({ ok: true }),
  };
  return [login, cancel, switchTo, logout] as unknown as AnyHandler[];
}

function need<T>(x: T | undefined): T {
  if (!x) throw new Error("the inbox is not available");
  return x;
}

export function createReader(deps: {
  store: Store;
  gh: GitHub;
  repos: RepoReader;
  clock: Clock;
  workspaces?: WorkspaceManager;
  files?: FileReader;
  githubLogin?: () => string | undefined;
  inbox?: ReturnType<typeof createInboxReader>;
}): ReadCommandReader {
  const { store, gh, repos } = deps;
  return {
    async read(cmd: ReadCommandName, args: unknown) {
      switch (cmd) {
        case "repo.overview": return repos.overview(args as CommandArgs<"repo.overview">);
        case "repo.prs": return repos.prs(args as CommandArgs<"repo.prs">);
        case "pr.view": return repos.view(args as CommandArgs<"pr.view">);
        case "github.repos": return repos.userRepos((args as CommandArgs<"github.repos">).fresh, deps.githubLogin?.());
        case "repo.graph": return repos.graph(args as CommandArgs<"repo.graph">);
        case "repo.commit": return repos.commit(args as CommandArgs<"repo.commit">);
        case "fs.browse": {
          if (!deps.files) throw new Error("file reads are not available");
          return deps.files.browse((args as CommandArgs<"fs.browse">).path);
        }
        case "fs.list":
        case "fs.read": {
          if (!deps.files) throw new Error("file reads are not available");
          return cmd === "fs.list" ? deps.files.list(args as CommandArgs<"fs.list">) : deps.files.read(args as CommandArgs<"fs.read">);
        }
        case "inbox.threads": return need(deps.inbox).threads(args as CommandArgs<"inbox.threads">);
        case "inbox.thread": return need(deps.inbox).thread(args as CommandArgs<"inbox.thread">);
        case "inbox.session": return need(deps.inbox).session(args as CommandArgs<"inbox.session">);
        case "blob.read": return need(deps.inbox).blob(args as CommandArgs<"blob.read">);
        case "workspace.inspect": {
          const { workspace } = args as CommandArgs<"workspace.inspect">;
          const ws = store.get<Workspace>("workspaces", workspace);
          if (!ws) throw new Error(`unknown workspace: ${workspace}`);
          const unpushed = deps.workspaces ? await deps.workspaces.checkWork(ws.repos) : [];
          return {
            workspace: ws.id,
            folder: ws.folder,
            managed: ws.managed === true,
            unpushed,
            read_at: deps.clock.now().toISOString(),
          } satisfies WorkspaceInspect;
        }
      }
    },
  };
}
