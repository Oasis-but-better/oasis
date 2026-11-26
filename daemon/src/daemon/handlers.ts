// Command handlers that belong to no stream: chat, asks, plans, compaction, settings, API keys, and the
// reader for read commands. Plus the wrapper that puts every appended log line on the Bus.

import type { LeadAgent } from "../agent/index.ts";
import { decisionsFrom } from "../agent/decisions.ts";
import { attachmentText, attachmentsDir, checkAttachments, removeAttachment, saveForMessage } from "../agent/attachments.ts";
import type {
  AgentLogEvent, ApiKeyStatus, CommandArgs, CommandName, LogEvent, Plan, PullRequest, Repo, RunDiff, Settings, Task, WorkerProvider, Workspace,
} from "../contract/index.ts";
import type { Bus, CommandContext, CommandHandler } from "../core/index.ts";
import type { GitHub } from "../github/gh.ts";
import type { RepoReader } from "../github/overview.ts";
import type { FileReader } from "../workspace/files.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { CommandRefused } from "../core/refusal.ts";
import { parseManifest } from "../env/manifest.ts";
import type { EnvService } from "../env/service.ts";
import type { ReadCommandName, ReadCommandReader } from "../server/index.ts";
import type { Tx } from "../store/index.ts";
import { pushStatus } from "../push/service.ts";
import { CONFIG_DIR_PROVIDERS } from "../workers/capabilities.ts";
import { checkModel } from "../workers/model.ts";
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
  /** The workspace environment: the paste guard on `chat.send`, status for an answered `oasis.env_request`. */
  env?: EnvService;
  /** Queue a worker task that commits `.oasis/env.yml` to the repo. Returns the task id. */
  startEnvManifest?(workspace: string, repo: string, manifest: string): number;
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

/** The open call of `tool` whose own id is `call`: no result yet, no answer logged. Returns its input. */
function openProposal<I>(tx: Tx, workspace: string, call: string, tool: string): I | undefined {
  const evs = tx.readEvents(`agent:${workspace}`) as { type: string; tool?: string; call?: string; ask?: string; input?: { id?: string } }[];
  const proposal = evs.find((e) => e.type === "tool_call" && e.tool === tool && e.input?.id === call);
  if (!proposal) return undefined;
  if (evs.some((e) => (e.type === "tool_result" && e.call === proposal.call) || (e.type === "user_answer" && e.ask === call))) return undefined;
  return proposal.input as I;
}
const openMemoryProposal = (tx: Tx, workspace: string, call: string): { note: string } | undefined => {
  const i = openProposal<{ note?: string }>(tx, workspace, call, "oasis.propose_memory");
  return i ? { note: i.note ?? "" } : undefined;
};

export function createLeadHandlers(deps: LeadHandlerDeps): AnyHandler[] {
  const { store } = deps;
  // The lead reacts after the command commits; a failure there is the lead's `error` event, not the ack's.
  const later = (tx: Tx, fn: () => Promise<unknown>) => tx.afterCommit(() => void fn().catch(() => undefined));

  const chatSend: CommandHandler<"chat.send", undefined> = {
    cmd: "chat.send",
    apply(tx, args, _p, ctx) {
      const ws = liveWorkspace((i) => tx.get("workspaces", i), args.workspace);
      const files = args.attachments ?? [];
      if (args.text.trim() === "" && files.length === 0) throw new Error("message is empty");
      // A secret pasted into chat never reaches the lead or the log: the app offers to store it in the vault instead.
      const hit = deps.env?.guard(args.text);
      if (hit) throw new CommandRefused("looks_like_secret", { name_hint: hit.name_hint });
      const dir = attachmentsDir(store.dataDir);
      checkAttachments(dir, files);
      // A text attachment (text/*, JSON, or any UTF-8 file the lead would inline) is checked the same way.
      for (const id of files) {
        const t = deps.env ? attachmentText(dir, id) : undefined;
        const found = t !== undefined ? deps.env?.guard(t) : null;
        if (found) {
          removeAttachment(dir, id);
          throw new CommandRefused("looks_like_secret", { name_hint: found.name_hint, attachment: id });
        }
      }
      // Save the copies a worker will need next to the workspace; the lead's request builder does the same if one is missing.
      if (files.length) tx.afterCommit(() => { try { saveForMessage(dir, ws.folder, files); } catch { /* the request builder retries */ } });
      // The bus subscriber in `startDaemon` wakes the lead from this line.
      tx.appendEvent(`agent:${args.workspace}`, {
        type: "user_message", source: ctx.source ?? "ios", text: args.text, ...(args.attachments?.length ? { attachments: args.attachments } : {}),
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
      const envProposal = openProposal<{ repo: string; manifest: string }>(tx, args.workspace, args.call, "oasis.env_propose");
      const envRequest = openProposal<{ names: string[] }>(tx, args.workspace, args.call, "oasis.env_request");
      for (const a of args.answers ?? []) {
        // Every answer, an edited manifest too: a manifest holds names only.
        const hit = a.text ? deps.env?.guard(a.text) : null;
        if (hit) throw new CommandRefused("looks_like_secret", { name_hint: hit.name_hint });
      }
      let text = answerText(args);
      let startManifest: { repo: string; manifest: string } | undefined;
      if (envRequest) {
        const state = deps.env?.state(args.workspace);
        text = args.skipped
          ? "The user dismissed the environment request. Do not ask for the values again unless the user asks."
          : `The user closed the environment request. Status now: ${envRequest.names.map((n) => `${n} ${state?.vars.find((v) => v.name === n)?.status ?? "not in any manifest"}`).join(", ")}.`;
      }
      if (envProposal) {
        if (args.skipped) text = "The user discarded the environment manifest. Nothing was written.";
        else {
          // Text in the answer is the user's edit of the manifest.
          const manifest = args.answers?.[0]?.text?.trim() || envProposal.manifest;
          const parsed = parseManifest(manifest);
          if (!parsed.ok) throw new Error(`the manifest is not valid: ${parsed.error}`);
          if (!deps.startEnvManifest) throw new Error("this daemon cannot start the worker that writes the manifest");
          startManifest = { repo: envProposal.repo, manifest };
          text = "The user approved the environment manifest.";
        }
      }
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
        type: "user_answer", ask: args.call, source: ctx.source ?? "ios",
        ...(args.answers ? { answers: args.answers } : {}), ...(args.skipped ? { skipped: true } : {}),
      });
      if (startManifest) {
        const m = startManifest;
        // The task is queued after the commit, then the lead hears which one it is.
        later(tx, async () => {
          let note: string;
          try {
            const id = deps.startEnvManifest?.(args.workspace, m.repo, m.manifest);
            note = `${text} Oasis queued task ${id} to commit .oasis/env.yml in ${m.repo}. Refer to it as task ${id}; the user reviews the PR.`;
          } catch (e) {
            note = `${text} Oasis could not queue the task: ${e instanceof Error ? e.message : String(e)}. Start a worker yourself to write .oasis/env.yml.`;
          }
          await deps.lead(args.workspace).resume(args.workspace, args.call, { text: note });
        });
      } else later(tx, () => deps.lead(args.workspace).resume(args.workspace, args.call, { text }));
      return { ok: true };
    },
  };

  const planStart: CommandHandler<"plan.start", undefined> = {
    cmd: "plan.start",
    apply(tx, args, _p, ctx) {
      const plan = tx.get<Plan>("plans", planKey(args.plan, args.version));
      if (!plan) throw new Error(`unknown plan: ${args.plan} v${args.version}`);
      if (plan.started) throw new Error(`plan ${args.plan} v${args.version} is already started`);
      const model = checkModel(args.model);
      const next: Plan = { ...plan, started: true, started_at: ctx.clock.now().toISOString(), ...(model ? { worker_model: model } : {}), ...(args.permission ? { worker_permission: args.permission } : {}) };
      tx.upsert("plans", planKey(plan.id, plan.version), next, plan.workspace);
      tx.appendEvent(`agent:${plan.workspace}`, { type: "user_action", action: "start_plan", plan: plan.id, source: ctx.source ?? "ios" });
      tx.afterCommit(() => ctx.bus.emit("state", { entity: "plan", id: planKey(plan.id, plan.version), value: next }));
      later(tx, () =>
        deps.lead(plan.workspace).resume(plan.workspace, plan.id, {
          text: `The user started plan ${plan.id} version ${plan.version}.${model ? ` The user chose worker model ${model}: do not pass a model to oasis.start_worker.` : ""} Start its tasks with oasis.start_worker.`,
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

  /** Only the user changes a decision. Appends `decision_updated`; the earlier lines stay. */
  const decisionUpdate: CommandHandler<"decision.update", undefined> = {
    cmd: "decision.update",
    apply(tx, args, _p, ctx) {
      liveWorkspace((i) => tx.get("workspaces", i), args.workspace);
      const session = `agent:${args.workspace}` as const;
      const d = decisionsFrom(tx.readEvents(session) as AgentLogEvent[]).find((x) => x.id === args.id);
      if (!d) throw new Error(`unknown decision: ${args.id}`);
      const note = args.note?.trim();
      const hit = note ? deps.env?.guard(note) : null;
      if (hit) throw new CommandRefused("looks_like_secret", { name_hint: hit.name_hint });
      if (d.status === args.status && !note) return { ok: true };
      tx.appendEvent(session, { type: "decision_updated", id: args.id, status: args.status, ...(note ? { note } : {}), source: ctx.source ?? "ios" });
      return { ok: true };
    },
  };

  const settingsUpdate: CommandHandler<"settings.update", undefined> = {
    cmd: "settings.update",
    apply(tx, args, _p, ctx) {
      const cur = tx.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
      const next: Partial<Settings> = { ...cur };
      if (args.pushback !== undefined) next.pushback = args.pushback;
      if (args.user_name !== undefined) {
        const n = args.user_name.trim().replace(/\s+/g, " ");
        if (n.length > 60) throw new Error("user_name must be 60 characters or fewer");
        if (n) next.user_name = n;
        else delete next.user_name;
      }
      if (args.merge_method !== undefined) next.merge_method = args.merge_method;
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
      if (args.worker_models !== undefined) {
        const models = { ...(cur.worker_models ?? {}) };
        for (const [p, m] of Object.entries(args.worker_models) as [WorkerProvider, string | null][]) {
          const id = m === null ? undefined : checkModel(m);
          if (id) models[p] = id;
          else delete models[p];
        }
        if (Object.keys(models).length) next.worker_models = models;
        else delete next.worker_models;
      }
      if (args.worker_efforts !== undefined) {
        const efforts = { ...(cur.worker_efforts ?? {}) };
        for (const [p, e] of Object.entries(args.worker_efforts) as [WorkerProvider, string | null][]) {
          const v = e?.trim();
          if (v && !/^[a-z]{2,12}$/.test(v)) throw new Error(`worker_efforts.${p} must be an effort name like "high"`);
          if (v) efforts[p] = v;
          else delete efforts[p];
        }
        if (Object.keys(efforts).length) next.worker_efforts = efforts;
        else delete next.worker_efforts;
      }
      if (args.claude_runtime !== undefined) next.claude_runtime = args.claude_runtime;
      for (const key of ["compact_prune_ratio", "compact_summary_ratio"] as const) {
        const v = args[key];
        if (v === undefined) continue;
        if (!(v > 0 && v <= 1)) throw new Error(`${key} must be above 0 and at most 1`);
        next[key] = v;
      }
      if (next.compact_prune_ratio !== undefined || next.compact_summary_ratio !== undefined) {
        const prune = next.compact_prune_ratio ?? 0.5;
        const summary = next.compact_summary_ratio ?? 0.8;
        if (prune >= summary) throw new Error("compact_prune_ratio must be below compact_summary_ratio");
      }
      if (args.compact_keep_turns !== undefined) {
        const n = args.compact_keep_turns;
        if (!Number.isInteger(n) || n < 2 || n > 100) throw new Error("compact_keep_turns must be a whole number from 2 to 100");
        next.compact_keep_turns = n;
      }
      if (args.compact_keep_tokens !== undefined) {
        const n = args.compact_keep_tokens;
        if (!Number.isInteger(n) || n < 2_000 || n > 200_000) throw new Error("compact_keep_tokens must be a whole number from 2000 to 200000");
        next.compact_keep_tokens = n;
      }
      if (args.compact_model !== undefined) {
        const m = args.compact_model?.trim();
        if (!m) delete next.compact_model;
        else if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/.test(m)) throw new Error("compact_model must look like provider/model");
        else next.compact_model = m;
      }
      if (args.compact_idle_min_tokens !== undefined) {
        const n = args.compact_idle_min_tokens;
        if (!Number.isInteger(n) || n < 0 || n > 2_000_000) throw new Error("compact_idle_min_tokens must be a whole number from 0 to 2000000");
        next.compact_idle_min_tokens = n;
      }
      if (args.compact_idle_mode !== undefined) next.compact_idle_mode = args.compact_idle_mode;
      if (args.lead_fallback_model !== undefined) {
        const m = args.lead_fallback_model?.trim();
        if (!m) delete next.lead_fallback_model;
        else if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/.test(m)) throw new Error("lead_fallback_model must look like provider/model");
        else next.lead_fallback_model = m;
      }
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
      if (args.decisions_export !== undefined) next.decisions_export = args.decisions_export;
      if (args.worker_provider !== undefined) next.worker_provider = args.worker_provider;
      if (args.auto_rebase !== undefined) next.auto_rebase = args.auto_rebase;
      if (args.lead_can_merge !== undefined) next.lead_can_merge = args.lead_can_merge;
      if (args.keep_awake !== undefined) next.keep_awake = args.keep_awake;
      if (args.keep_awake_on_battery !== undefined) next.keep_awake_on_battery = args.keep_awake_on_battery;
      if (args.delete_branch !== undefined) next.delete_branch = args.delete_branch;
      if (args.push_enabled !== undefined) {
        next.push_enabled = args.push_enabled;
        next.push = pushStatus(tx, args.push_enabled);
      }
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

  return asAny([chatSend, askAnswer, planStart, compact, decisionUpdate, settingsUpdate, apikeySet, apikeyRemove]);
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

export function createReader(deps: { store: Store; gh: GitHub; repos: RepoReader; files?: FileReader; runDiff?: (task: number, run: number) => Promise<RunDiff> }): ReadCommandReader {
  const { store, gh, repos } = deps;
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
        case "repo.overview": return repos.overview(args as CommandArgs<"repo.overview">);
        case "repo.prs": return repos.prs(args as CommandArgs<"repo.prs">);
        case "pr.view": return repos.view(args as CommandArgs<"pr.view">);
        case "repo.graph": return repos.graph(args as CommandArgs<"repo.graph">);
        case "repo.commit": return repos.commit(args as CommandArgs<"repo.commit">);
        case "fs.list":
        case "fs.read": {
          if (!deps.files) throw new Error("file reads are not available");
          return cmd === "fs.list" ? deps.files.list(args as CommandArgs<"fs.list">) : deps.files.read(args as CommandArgs<"fs.read">);
        }
        case "task.transcript": {
          const { task } = args as CommandArgs<"task.transcript">;
          if (!store.get<Task>("tasks", String(task))) throw new Error(`unknown task: ${task}`);
          return { task, events: store.readEvents(`worker:${task}`) };
        }
        case "task.run_diff": {
          const a = args as CommandArgs<"task.run_diff">;
          if (!deps.runDiff) throw new Error("run diffs are not available");
          return deps.runDiff(a.task, a.run);
        }
        case "evidence.get": {
          const a = args as CommandArgs<"evidence.get">;
          const p = pr(a.pr);
          const log = store.readEvents(`worker:${p.task}`);
          // Only the latest description's screenshots: a rewritten description replaces its images.
          const ev = log.filter((e) => e.type === "evidence");
          const batch = (ev[ev.length - 1] as { batch?: string } | undefined)?.batch;
          const items = log
            .filter((e) => e.type === "check" || (e.type === "evidence" && (e as { batch?: string }).batch === batch))
            .map((e) => {
              const file = (e as { file?: string }).file;
              const data = e.type === "evidence" && file ? store.getBlob(file)?.toString("base64") : undefined;
              return { ...e, id: String(e.seq), ...(data ? { data, mime: "image/jpeg" } : {}) };
            });
          return { pr: p.id, items: a.item ? items.filter((i) => i.id === a.item) : items };
        }
      }
    },
  };
}
