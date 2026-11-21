// Command handlers that belong to no stream: chat, asks, plans, compaction, settings, API keys, and the
// reader for read commands. Plus the wrapper that puts every appended log line on the Bus.

import type { LeadAgent } from "../agent/index.ts";
import type {
  ApiKeyStatus, CommandArgs, CommandName, LogEvent, Plan, PullRequest, Repo, Settings, Task, Workspace,
} from "../contract/index.ts";
import type { Bus, CommandContext, CommandHandler } from "../core/index.ts";
import type { GitHub } from "../github/gh.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import type { ReadCommandName, ReadCommandReader } from "../server/index.ts";
import type { Tx } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import type { KeySource } from "./keys.ts";

type Ctx = Omit<CommandContext, "tx">;
type AnyHandler = CommandHandler<CommandName, never>;

const asAny = (hs: unknown[]): AnyHandler[] => hs as AnyHandler[];

export const planKey = (plan: string, version: number): string => `${plan}:${version}`;

// ---- Events onto the Bus ----

/** A Tx whose appended log lines go to the Bus after commit. */
function eventTx(tx: Tx, bus: Bus): Tx {
  return {
    appendEvent(session, body) {
      const e = tx.appendEvent(session, body);
      tx.afterCommit(() => bus.emit("event", e));
      return e;
    },
    upsert: (t, id, v, w) => tx.upsert(t, id, v, w),
    remove: (t, id) => tx.remove(t, id),
    get: <T>(t: Parameters<Tx["get"]>[0], id: string) => tx.get<T>(t, id),
    readEvents: (s, a, l) => tx.readEvents(s, a, l),
    afterCommit: (fn) => tx.afterCommit(fn),
  };
}

/**
 * Every handler's log lines reach clients live, whichever stream wrote them. The Bus drops a line it has seen,
 * so a handler that already emits does not send twice. `workspace.create` answers `{workspace}` (protocol.md).
 */
export function forwardEvents(handlers: AnyHandler[], bus: Bus): AnyHandler[] {
  return handlers.map((h) => {
    const inner = h as unknown as CommandHandler<CommandName, unknown>;
    return {
      cmd: inner.cmd,
      ...(inner.prepare ? { prepare: inner.prepare.bind(inner) } : {}),
      apply(tx: Tx, args: unknown, prepared: unknown, ctx: Ctx) {
        const out = inner.apply(eventTx(tx, bus), args as never, prepared, ctx);
        return inner.cmd === "workspace.create" ? { workspace: (out as Workspace).id } : out;
      },
    } as unknown as AnyHandler;
  });
}

/** A Bus that emits each `event` line once. */
export function dedupEvents(bus: Bus): Bus {
  const seen = new Set<string>();
  return {
    on: (topic, handler) => bus.on(topic, handler),
    emit(topic, payload) {
      if (topic === "event") {
        const e = payload as LogEvent;
        const k = `${e.session}:${e.seq}`;
        if (seen.has(k)) return;
        seen.add(k);
        if (seen.size > 5000) seen.delete(seen.values().next().value as string);
      }
      bus.emit(topic, payload);
    },
  };
}

// ---- Lead commands ----

export interface LeadHandlerDeps {
  store: Store;
  keys: KeySource;
  /** The lead that serves a workspace (its `agent_provider`). */
  lead(workspace: string): LeadAgent;
  /** `manager.setMaxWorkers`, called after the settings change commits. */
  setMaxWorkers(n: number): void;
  /** A key was stored or removed: refresh what caches it. */
  keyChanged(provider: string, key: string | undefined): void;
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function liveWorkspace(get: (id: string) => Workspace | undefined, id: string): Workspace {
  const ws = get(id);
  if (!ws) throw new Error(`unknown workspace: ${id}`);
  if (ws.archived) throw new Error(`workspace ${id} is archived`);
  return ws;
}

function answerText(a: CommandArgs<"ask.answer">): string {
  if (a.skipped) return "The user skipped the question.";
  const list = a.answers ?? [];
  if (list.length === 0) return "The user answered with nothing.";
  return list
    .map((x, i) => `${x.question ? `${x.question}: ` : list.length > 1 ? `Question ${i + 1}: ` : ""}${x.text ?? (x.pick !== undefined ? `option ${x.pick + 1}` : "(no answer)")}`)
    .join("\n");
}

/** The open `oasis.propose_memory` call whose own id is `call`: no result yet, no answer logged. */
function openMemoryProposal(tx: Tx, workspace: string, call: string): { note: string } | undefined {
  const evs = tx.readEvents(`agent:${workspace}`) as { type: string; tool?: string; call?: string; ask?: string; input?: { id?: string; note?: string } }[];
  const proposal = evs.find((e) => e.type === "tool_call" && e.tool === "oasis.propose_memory" && e.input?.id === call);
  if (!proposal) return undefined;
  if (evs.some((e) => (e.type === "tool_result" && e.call === proposal.call) || (e.type === "user_answer" && e.ask === call))) return undefined;
  return { note: proposal.input?.note ?? "" };
}

export function createLeadHandlers(deps: LeadHandlerDeps): AnyHandler[] {
  const { store } = deps;
  // The lead reacts after the command commits; a failure there is the lead's `error` event, not the ack's.
  const later = (tx: Tx, fn: () => Promise<unknown>) => tx.afterCommit(() => void fn().catch(() => undefined));

  const chatSend: CommandHandler<"chat.send", undefined> = {
    cmd: "chat.send",
    apply(tx, args) {
      liveWorkspace((i) => tx.get("workspaces", i), args.workspace);
      if (args.text.trim() === "") throw new Error("message is empty");
      // The bus subscriber in `startDaemon` wakes the lead from this line.
      tx.appendEvent(`agent:${args.workspace}`, {
        type: "user_message", source: "ios", text: args.text, ...(args.attachments?.length ? { attachments: args.attachments } : {}),
      });
      return { ok: true };
    },
  };

  const askAnswer: CommandHandler<"ask.answer", undefined> = {
    cmd: "ask.answer",
    apply(tx, args, _p, ctx) {
      const ws = liveWorkspace((i) => tx.get("workspaces", i), args.workspace);
      // A memory proposal answered with text is saved (the text is the user's edit); `skipped` discards it.
      const memory = openMemoryProposal(tx, args.workspace, args.call);
      let text = answerText(args);
      if (memory) {
        if (args.skipped) text = "The user discarded the memory note. It was not saved.";
        else {
          const note = args.answers?.[0]?.text?.trim() || memory.note;
          if (!ws.memory.includes(note)) {
            const next: Workspace = { ...ws, memory: [...ws.memory, note] };
            tx.upsert("workspaces", ws.id, next, ws.id);
            tx.afterCommit(() => ctx.bus.emit("state", { entity: "workspace", id: ws.id, value: next }));
          }
          text = `The user saved this memory note: ${note}`;
        }
      }
      tx.appendEvent(`agent:${args.workspace}`, {
        type: "user_answer", ask: args.call, source: "ios",
        ...(args.answers ? { answers: args.answers } : {}), ...(args.skipped ? { skipped: true } : {}),
      });
      later(tx, () => deps.lead(args.workspace).resume(args.workspace, args.call, { text }));
      return { ok: true };
    },
  };

  const planStart: CommandHandler<"plan.start", undefined> = {
    cmd: "plan.start",
    apply(tx, args, _p, ctx) {
      const plan = tx.get<Plan>("plans", planKey(args.plan, args.version));
      if (!plan) throw new Error(`unknown plan: ${args.plan} v${args.version}`);
      if (plan.started) throw new Error(`plan ${args.plan} v${args.version} is already started`);
      const next: Plan = { ...plan, started: true };
      tx.upsert("plans", planKey(plan.id, plan.version), next, plan.workspace);
      tx.appendEvent(`agent:${plan.workspace}`, { type: "user_action", action: "start_plan", plan: plan.id, source: "ios" });
      tx.afterCommit(() => ctx.bus.emit("state", { entity: "plan", id: planKey(plan.id, plan.version), value: next }));
      later(tx, () =>
        deps.lead(plan.workspace).resume(plan.workspace, plan.id, {
          text: `The user started plan ${plan.id} version ${plan.version}. Start its tasks with oasis.start_task.`,
        }),
      );
      return { ok: true };
    },
  };

  const compact: CommandHandler<"session.compact", boolean> = {
    cmd: "session.compact",
    async prepare(args: CommandArgs<"session.compact">, ctx) {
      liveWorkspace((i) => ctx.store.get("workspaces", i), args.workspace);
      return (await deps.lead(args.workspace).compact(args.workspace)) !== undefined;
    },
    apply: (_tx, _args, compacted) => ({ compacted }),
  };

  const settingsUpdate: CommandHandler<"settings.update", undefined> = {
    cmd: "settings.update",
    apply(tx, args, _p, ctx) {
      const cur = tx.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
      const next: Partial<Settings> = { ...cur };
      if (args.pushback !== undefined) next.pushback = args.pushback;
      if (args.agent_provider !== undefined) {
        if (args.agent_provider !== cur.agent_provider && args.agent_model === undefined) delete next.agent_model;
        next.agent_provider = args.agent_provider;
      }
      if (args.agent_model !== undefined) {
        if (args.agent_model === "") delete next.agent_model;
        else next.agent_model = args.agent_model;
      }
      if (args.context_limit !== undefined) {
        const n = args.context_limit;
        if (n === null) delete next.context_limit;
        else if (!Number.isInteger(n) || n < 1) throw new Error("context_limit must be a whole number of tokens, 1 or more");
        else next.context_limit = n;
      }
      if (args.worker_provider !== undefined) next.worker_provider = args.worker_provider;
      if (args.auto_rebase !== undefined) next.auto_rebase = args.auto_rebase;
      if (args.lead_can_merge !== undefined) next.lead_can_merge = args.lead_can_merge;
      if (args.max_workers !== undefined) {
        if (!Number.isInteger(args.max_workers) || args.max_workers < 1) throw new Error("max_workers must be a whole number of 1 or more");
        next.max_workers = args.max_workers;
      }
      tx.upsert("settings", SETTINGS_ID, next);
      tx.afterCommit(() => ctx.bus.emit("state", { entity: "setting", id: SETTINGS_ID, value: next }));
      if (args.max_workers !== undefined) {
        const n = args.max_workers;
        tx.afterCommit(() => deps.setMaxWorkers(n));
      }
      return { ok: true };
    },
  };

  /** Records the key's status (never the key) in `settings.api_keys` and sends the settings upsert. */
  const status = (tx: Tx, ctx: Ctx, provider: string, set: boolean) => {
    const cur = tx.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
    const entry: ApiKeyStatus = { set, updated_at: ctx.clock.now().toISOString() };
    const next: Partial<Settings> = { ...cur, api_keys: { ...(cur.api_keys ?? {}), [provider]: entry } };
    tx.upsert("settings", SETTINGS_ID, next);
    tx.afterCommit(() => ctx.bus.emit("state", { entity: "setting", id: SETTINGS_ID, value: next }));
  };

  const apikeySet: CommandHandler<"apikey.set", undefined> = {
    async prepare(args: CommandArgs<"apikey.set">) {
      if (!PROVIDER_ID.test(args.provider)) throw new Error(`bad provider id: ${args.provider}`);
      if (args.key.trim() === "") throw new Error("key is empty");
      if (!(await deps.keys.set(args.provider, args.key))) throw new Error(`could not store the ${args.provider} key in the Keychain`);
      deps.keyChanged(args.provider, args.key);
    },
    cmd: "apikey.set",
    apply(tx, args, _p, ctx) {
      status(tx, ctx, args.provider, true);
      return { provider: args.provider, set: true }; // status only: the key never comes back
    },
  };

  const apikeyRemove: CommandHandler<"apikey.remove", undefined> = {
    cmd: "apikey.remove",
    async prepare(args: CommandArgs<"apikey.remove">) {
      if (!PROVIDER_ID.test(args.provider)) throw new Error(`bad provider id: ${args.provider}`);
      await deps.keys.remove(args.provider);
      deps.keyChanged(args.provider, undefined);
    },
    apply(tx, args, _p, ctx) {
      status(tx, ctx, args.provider, false);
      return { provider: args.provider, set: false };
    },
  };

  return asAny([chatSend, askAnswer, planStart, compact, settingsUpdate, apikeySet, apikeyRemove]);
}

/** Commands with no implementation yet: they answer with a clear error instead of "unknown command". */
export function createUnimplemented(): AnyHandler[] {
  return asAny(
    (["provider.connect", "provider.disconnect"] as const).map((cmd) => ({
      cmd,
      apply() {
        throw new Error(`${cmd} is not implemented in this daemon yet`);
      },
    })),
  );
}

// ---- Read commands ----

export function createReader(deps: { store: Store; gh: GitHub }): ReadCommandReader {
  const { store, gh } = deps;
  const pr = (id: number): PullRequest => {
    const p = store.get<PullRequest>("prs", String(id));
    if (!p) throw new Error(`unknown pr: ${id}`);
    return p;
  };
  return {
    async read(cmd: ReadCommandName, args: unknown) {
      switch (cmd) {
        case "pr.diff": {
          const p = pr((args as CommandArgs<"pr.diff">).pr);
          const ws = store.get<Workspace>("workspaces", p.workspace);
          const repo: Repo | undefined = p.repo ? ws?.repos.find((r) => r.id === p.repo) : ws?.repos[0];
          if (!repo) throw new Error(`pr ${p.id} has no repo`);
          return { pr: p.id, files: await gh.diffPr(repo.id, p.number ?? p.id) };
        }
        case "task.transcript": {
          const { task } = args as CommandArgs<"task.transcript">;
          if (!store.get<Task>("tasks", String(task))) throw new Error(`unknown task: ${task}`);
          return { task, events: store.readEvents(`worker:${task}`) };
        }
        case "evidence.get": {
          const a = args as CommandArgs<"evidence.get">;
          const p = pr(a.pr);
          const items = store
            .readEvents(`worker:${p.task}`)
            .filter((e) => e.type === "check" || e.type === "evidence")
            .map((e) => ({ ...e, id: String(e.seq) }));
          return { pr: p.id, items: a.item ? items.filter((i) => i.id === a.item) : items };
        }
      }
    },
  };
}
