// `oasis.*` tools (agent-loop.md, Tools). Pausing tools validate and return ok: the loop's `terminate`
// rule then writes `turn_paused` with the input's `id`. State tools are thin calls into
// `WorkerService` (stream E) and the command handlers (stream F).

import type { AgentLogEvent, CommandName, MergeMethod, PullRequest, WorkerProvider } from "../contract/index.ts";
import { playbookIds } from "../skills/skills.ts";
import { decisionsFrom, decisionText, nextDecisionId } from "../agent/decisions.ts";
import { DEFAULT_LIMIT, MAX_LIMIT, renderHits, searchHistory } from "../agent/history.ts";
import type { Bus, CommandHandler, LeadTool, ToolContext, ToolResult } from "../core/index.ts";
import { NAME_RE, parseManifest } from "../env/manifest.ts";
import type { EnvService } from "../env/service.ts";
import type { ServiceResult, WorkerService } from "./workerService.ts";
import { validModel } from "../workers/model.ts";
import { asObj, clip, fail, guarded, InputError, int, ok, pickRepo, reqInt, reqStr, str, strList, workspaceOf } from "./util.ts";

export interface OasisDeps {
  workers: WorkerService;
  /** Stream F's handlers (`createPrHandlers`, `createWorkspaceHandlers`). Looked up by `cmd`. */
  handlers: CommandHandler<CommandName, never>[];
  bus: Bus;
  /** The workspace environment (manifest, vault status). Without it the `oasis.env_*` tools answer that it is not available. */
  env?: EnvService;
}

const PROVIDERS: WorkerProvider[] = ["claude-code", "codex", "antigravity"];
const METHODS: MergeMethod[] = ["squash", "merge", "rebase"];

function provider(o: Record<string, unknown>, key: string): WorkerProvider {
  const v = reqStr(o, key);
  if (!PROVIDERS.includes(v as WorkerProvider)) throw new InputError(`${key} must be one of ${PROVIDERS.join(", ")}`);
  return v as WorkerProvider;
}

function svc(r: ServiceResult): ToolResult {
  return r.ok ? ok(r.text.split("\n", 1)[0] ?? "", r.text) : fail(r.text);
}

/** What the router does for an app command: prepare outside the transaction, apply inside one. */
async function runHandler(deps: OasisDeps, ctx: ToolContext, cmd: CommandName, args: unknown): Promise<unknown> {
  const h = deps.handlers.find((x) => (x as { cmd: string }).cmd === cmd) as CommandHandler<CommandName, unknown> | undefined;
  if (!h) throw new Error(`no handler for ${cmd}`);
  const hctx = { store: ctx.store, clock: ctx.clock, bus: deps.bus };
  const prepared = h.prepare ? await h.prepare(args as never, hctx) : undefined;
  // The id is stable per call, so a replayed call cannot apply twice.
  return ctx.store.runCommand(`lead:${ctx.session}:${ctx.call}`, (tx) => h.apply(tx, args as never, prepared, hctx)).result;
}

function lastNumber(pr: PullRequest): number {
  return pr.number ?? pr.id;
}

const prId = { type: "integer", description: "Oasis's PR id (`id` in live state), not the GitHub number." };
const taskId = { type: "integer", description: "Task id, as oasis.start_worker or oasis.list_tasks gave it." };
const planTask = { type: "integer", description: "The task's number in the started plan, from 1. Oasis gives the worker its own task id." };

export function createOasisTools(deps: OasisDeps): LeadTool[] {
  const { workers } = deps;

  const askUser: LeadTool = {
    name: "oasis.ask_user",
    description: "Ask the user 1 to 3 questions, each with options. Pauses the turn until they answer.",
    effect: "needsUser",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Unique id for this ask." },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: {
            type: "object",
            properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } }, multi: { type: "boolean" } },
            required: ["question", "options"],
          },
        },
      },
      required: ["id", "questions"],
    },
    run: (input) =>
      guarded(async () => {
        const o = asObj(input);
        reqStr(o, "id", 100);
        let qs = o.questions;
        if (qs === undefined && typeof o.question === "string") qs = [{ question: o.question, options: o.options ?? [] }];
        if (!Array.isArray(qs) || qs.length < 1 || qs.length > 3) throw new InputError("questions must hold 1 to 3 items");
        for (const q of qs) {
          const qo = asObj(q);
          reqStr(qo, "question", 1000);
          const opts = strList(qo, "options");
          if (opts && opts.length > 8) throw new InputError("at most 8 options per question");
        }
        return ok(`Asked ${qs.length} question${qs.length === 1 ? "" : "s"}`, "waiting for the user's answer");
      }),
  };

  const proposePlan: LeadTool = {
    name: "oasis.propose_plan",
    description: "Propose a plan (a new one, or a new version): tasks with a repo, acceptance criteria, and an optional check and evidence. Pauses until the user starts or changes it.",
    effect: "needsUser",
    schema: {
      type: "object",
      properties: {
        id: { type: "string" },
        tasks: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              repo: { type: "string" },
              playbook: { type: "string", enum: playbookIds(), description: "How the worker works: the playbook in ~/.oasis/skills/INDEX.md. Default feature." },
              criteria: { type: "array", items: { type: "string" }, minItems: 1 },
              check: { type: "string" },
              evidence: { type: "string" },
            },
            required: ["title", "repo", "criteria"],
          },
        },
      },
      required: ["id", "tasks"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        reqStr(o, "id", 100);
        const tasks = o.tasks;
        if (!Array.isArray(tasks) || tasks.length === 0) throw new InputError("tasks must hold at least one task");
        const ws = workspaceOf(ctx);
        for (const t of tasks) {
          const to = asObj(t);
          reqStr(to, "title", 300);
          const repo = reqStr(to, "repo");
          if (!ws.repos.some((r) => r.id === repo)) throw new InputError(`unknown repo: ${repo} (workspace repos: ${ws.repos.map((r) => r.id).join(", ")})`);
          const crit = strList(to, "criteria") as string[];
          if (crit.length === 0 || crit.some((c) => c.trim() === "")) throw new InputError("each task needs non-empty criteria");
          const pb = str(to, "playbook", { optional: true, max: 40 });
          if (pb && !playbookIds().includes(pb)) throw new InputError(`unknown playbook: ${pb} (${playbookIds().join(", ")})`);
          str(to, "check", { optional: true, max: 500 });
          str(to, "evidence", { optional: true, max: 1000 });
        }
        return ok(`Proposed a plan of ${tasks.length} task${tasks.length === 1 ? "" : "s"}`, "waiting for the user");
      }),
  };

  const requestApproval: LeadTool = {
    name: "oasis.request_approval",
    description: "Ask the user to approve a command a worker is blocked on. Pauses the turn.",
    effect: "needsUser",
    schema: {
      type: "object",
      properties: { id: { type: "string" }, task: taskId, command: { type: "string" }, reason: { type: "string" }, tries: { type: "integer" } },
      required: ["id", "task", "command"],
    },
    run: (input) =>
      guarded(async () => {
        const o = asObj(input);
        reqStr(o, "id", 100);
        reqInt(o, "task");
        const command = reqStr(o, "command", 2000);
        str(o, "reason", { optional: true, max: 1000 });
        int(o, "tries", { optional: true });
        return ok(`Asked approval: ${command.slice(0, 80)}`, "waiting for the user's decision");
      }),
  };

  const proposeMemory: LeadTool = {
    name: "oasis.propose_memory",
    description: "Propose a note for the workspace memory, with the reason in one line. The user edits and saves or discards it. Pauses the turn.",
    effect: "needsUser",
    schema: {
      type: "object",
      properties: { id: { type: "string" }, note: { type: "string" }, reason: { type: "string" } },
      required: ["id", "note", "reason"],
    },
    run: (input) =>
      guarded(async () => {
        const o = asObj(input);
        reqStr(o, "id", 100);
        reqStr(o, "note", 2000);
        const reason = reqStr(o, "reason", 500);
        if (reason.includes("\n")) throw new InputError("reason must be one line");
        return ok("Proposed a memory note", "waiting for the user");
      }),
  };

  const envPropose: LeadTool = {
    name: "oasis.env_propose",
    description:
      "Propose `.oasis/env.yml` for one repo after reading it (.env.example, xcconfig, Package.swift, package.json, compose files, README). `manifest` is the YAML text: version 1, vars (name, kind secret|config, purpose, required, where, tier test|dev|production, default for config only), setup commands, profiles (run, needs, service, ready). Names only, never a value. The user approves or edits it; Oasis then starts a worker to commit the file. Pauses the turn.",
    effect: "needsUser",
    schema: {
      type: "object",
      properties: { id: { type: "string" }, repo: { type: "string" }, manifest: { type: "string", description: "The YAML text of .oasis/env.yml." } },
      required: ["id", "repo", "manifest"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        reqStr(o, "id", 100);
        const repo = pickRepo(workspaceOf(ctx), reqStr(o, "repo", 200));
        const parsed = parseManifest(reqStr(o, "manifest", 20_000));
        if (!parsed.ok) throw new InputError(`manifest is not valid: ${parsed.error}`);
        return ok(`Proposed an environment manifest for ${repo.id}`, "waiting for the user");
      }),
  };

  const envRequest: LeadTool = {
    name: "oasis.env_request",
    description:
      "Ask the user to fill environment values (by name) in the app's Environment page. Shows an \"Environment needed\" card and pauses the turn until they finish or dismiss it. Never ask for a value in chat.",
    effect: "needsUser",
    schema: {
      type: "object",
      properties: { id: { type: "string" }, names: { type: "array", items: { type: "string" } }, note: { type: "string" } },
      required: ["id", "names", "note"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        reqStr(o, "id", 100);
        const names = strList(o, "names") as string[];
        if (names.length === 0 || names.length > 30) throw new InputError("names must list 1 to 30 variables");
        const bad = names.filter((n) => !NAME_RE.test(n));
        if (bad.length) throw new InputError(`not a valid name (use [A-Z_][A-Z0-9_]*): ${bad.join(", ")}`);
        const note = reqStr(o, "note", 500);
        const e = ctx.store.appendEvent(ctx.session, { type: "env_requested", names: [...new Set(names)], note });
        deps.bus.emit("event", e);
        return ok(`Asked for ${names.join(", ")}`, "waiting for the user");
      }),
  };

  const envStatus: LeadTool = {
    name: "oasis.env_status",
    description: "Read the workspace environment: each variable's status (set, missing, default), each profile's approval and last result. Never a value.",
    effect: "readOnly",
    schema: { type: "object", properties: {} },
    run: (_i, ctx) =>
      guarded(async () => {
        if (!deps.env) return fail("the environment is not available on this daemon");
        const s = deps.env.state(ctx.workspace);
        const lines = [
          ...s.vars.map((v) => `${v.name} (${v.kind}, ${v.repo}${v.required ? ", required" : ""}${v.tier === "dev" ? "" : `, ${v.tier}`}): ${v.status}${v.set_at ? ` since ${v.set_at.slice(0, 10)}` : ""}`),
          ...s.profiles.map((p) => `profile ${p.repo}:${p.name}${p.service ? " (service)" : ""}: ${p.approved ? "approved" : "NOT approved"}${p.last ? `, last run ${p.last.ok ? "ok" : "failed"} at ${p.last.at}` : ""}`),
          ...s.setup.map((x) => `setup ${x.repo}: ${x.approved ? "approved" : "NOT approved"}`),
          ...(s.problems ?? []).map((p) => `problem in ${p.repo}: ${p.message}`),
        ];
        const text = lines.length ? lines.join("\n") : "No environment manifest yet. Propose one with oasis.env_propose.";
        return ok(`${s.vars.length} variables, ${s.profiles.length} profiles`, text);
      }),
  };

  const startWorker: LeadTool = {
    name: "oasis.start_worker",
    description: "Start a worker on a task of the started plan, in its own branch and worktree.",
    effect: "changesState",
    schema: {
      type: "object",
      properties: { task: planTask, title: { type: "string" }, repo: { type: "string" }, branch: { type: "string" }, provider: { type: "string", enum: PROVIDERS }, model: { type: "string", description: "Model id for that worker CLI. Omit to use the workspace default; set it only when the user asked for a model." } },
      required: ["task", "title", "repo", "branch", "provider"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const ws = workspaceOf(ctx);
        const repo = reqStr(o, "repo");
        if (!ws.repos.some((r) => r.id === repo)) throw new InputError(`unknown repo: ${repo}`);
        const model = str(o, "model", { optional: true, max: 120 });
        if (model && !validModel(model)) throw new InputError(`bad model id: ${model}`);
        const branch = reqStr(o, "branch", 200);
        if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.includes("..")) throw new InputError("bad branch name");
        return svc(await workers.start(ctx.workspace, { task: reqInt(o, "task"), title: reqStr(o, "title", 300), repo, branch, provider: provider(o, "provider"), ...(model ? { model } : {}) }));
      }),
  };

  const messageWorker: LeadTool = {
    name: "oasis.message_worker",
    description: "Add to a worker's brief or acceptance criteria. The worker resumes with the addition.",
    effect: "changesState",
    schema: {
      type: "object",
      properties: { task: taskId, brief_add: { type: "string" }, criteria_add: { type: "array", items: { type: "string" } } },
      required: ["task"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const brief_add = str(o, "brief_add", { optional: true });
        const criteria_add = strList(o, "criteria_add", { optional: true });
        if (!brief_add && !(criteria_add && criteria_add.length)) throw new InputError("give brief_add or criteria_add");
        return svc(await workers.message(ctx.workspace, {
          task: reqInt(o, "task"), ...(brief_add ? { brief_add } : {}), ...(criteria_add?.length ? { criteria_add } : {}),
        }));
      }),
  };

  const stopWorker: LeadTool = {
    name: "oasis.stop_worker",
    description: "Stop a task's worker. The branch is kept.",
    effect: "changesState",
    schema: { type: "object", properties: { task: taskId }, required: ["task"] },
    run: (input, ctx) => guarded(async () => svc(await workers.stop(ctx.workspace, reqInt(asObj(input), "task")))),
  };

  const handoff: LeadTool = {
    name: "oasis.handoff",
    description: "Hand a task to another worker provider, with an optional note. The new worker starts from the branch.",
    effect: "changesState",
    schema: {
      type: "object",
      properties: { task: taskId, to: { type: "string", enum: PROVIDERS }, note: { type: "string" } },
      required: ["task", "to"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const note = str(o, "note", { optional: true });
        return svc(await workers.handoff(ctx.workspace, { task: reqInt(o, "task"), to: provider(o, "to"), ...(note ? { note } : {}) }));
      }),
  };

  const runCheck: LeadTool = {
    name: "oasis.run_check",
    description: "Run the task's check command now and return the result.",
    effect: "changesState",
    schema: { type: "object", properties: { task: taskId }, required: ["task"] },
    run: (input, ctx) => guarded(async () => svc(await workers.runCheck(ctx.workspace, reqInt(asObj(input), "task")))),
  };

  const listTasks: LeadTool = {
    name: "oasis.list_tasks",
    description: "List the workspace's tasks with their status.",
    effect: "readOnly",
    schema: { type: "object", properties: {} },
    run: (_i, ctx) => guarded(async () => svc(await workers.listTasks(ctx.workspace))),
  };

  const readTask: LeadTool = {
    name: "oasis.read_task",
    description: "Read one task: status, recent activity and a summary of the worker's transcript.",
    effect: "readOnly",
    schema: { type: "object", properties: { task: taskId }, required: ["task"] },
    run: (input, ctx) => guarded(async () => svc(await workers.readTask(ctx.workspace, reqInt(asObj(input), "task")))),
  };

  const readEvidence: LeadTool = {
    name: "oasis.read_evidence",
    description: "Read the evidence collected for a PR.",
    effect: "readOnly",
    schema: { type: "object", properties: { pr: prId }, required: ["pr"] },
    run: (input, ctx) => guarded(async () => svc(await workers.readEvidence(ctx.workspace, reqInt(asObj(input), "pr")))),
  };

  const mergePr: LeadTool = {
    name: "oasis.merge_pr",
    description: "Merge an open PR of this workspace. Method defaults to the repo's or the user's setting.",
    effect: "changesState",
    schema: {
      type: "object",
      properties: { pr: prId, method: { type: "string", enum: METHODS } },
      required: ["pr"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const id = reqInt(o, "pr");
        const method = str(o, "method", { optional: true });
        if (method !== undefined && !METHODS.includes(method as MergeMethod)) throw new InputError(`method must be one of ${METHODS.join(", ")}`);
        const pr = ctx.store.get<PullRequest>("prs", String(id));
        if (!pr || pr.workspace !== ctx.workspace) throw new InputError(`unknown pr: ${id}`);
        if (pr.state !== "open") throw new InputError(`pr ${id} is ${pr.state}, not open`);
        // Merging changes main, and main may deploy. Off unless the user turned it on.
        const settings = ctx.store.get<{ lead_can_merge?: boolean }>("settings", "global");
        if (settings?.lead_can_merge !== true) {
          throw new InputError(`Merging is off for the lead. Tell the user PR #${lastNumber(pr)} is ready and let them merge it in the app or on GitHub.`);
        }
        const r = (await runHandler(deps, ctx, "pr.merge", { pr: id, ...(method ? { method } : {}) })) as { method: string; rebased?: { status: string }[] };
        const rebased = r.rebased?.length ? `; rebased ${r.rebased.filter((x) => x.status === "rebased").length}/${r.rebased.length} open PRs` : "";
        return ok(`Merged PR #${lastNumber(pr)} (${r.method})`, `Merged PR #${lastNumber(pr)} "${pr.title}" with ${r.method}${rebased}`);
      }),
  };

  const listPrs: LeadTool = {
    name: "oasis.list_prs",
    description: "List the workspace's PRs with state, task and changed files.",
    effect: "readOnly",
    schema: { type: "object", properties: {} },
    run: (_i, ctx) =>
      guarded(async () => {
        const prs = ctx.store.list<PullRequest>("prs", ctx.workspace);
        if (!prs.length) return ok("No PRs", "No PRs");
        const text = prs
          .map((p) => `#${p.id} [${p.state}] task ${p.task}${p.repo ? ` ${p.repo}` : ""} ${p.branch}: ${p.title} (${p.files.length} files; check: ${p.oasis_check})`)
          .join("\n");
        return ok(`${prs.length} PRs`, text);
      }),
  };

  const setCheck: LeadTool = {
    name: "oasis.set_check",
    description:
      "Set a repo's check command. Only when the repo's check is \"Not set\": propose a command to the user with oasis.ask_user first, then call this with the answer. " +
      "Without `command` it reports the current value.",
    effect: "changesState",
    schema: { type: "object", properties: { repo: { type: "string" }, command: { type: "string" } }, required: ["repo"] },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const ws = workspaceOf(ctx);
        const repoId = reqStr(o, "repo");
        const repo = ws.repos.find((r) => r.id === repoId);
        if (!repo) throw new InputError(`unknown repo: ${repoId}`);
        const command = str(o, "command", { optional: true, max: 500 });
        if (command === undefined) {
          return ok(`${repoId} check: ${repo.check ?? "Not set"}`, repo.check ? `check is: ${repo.check}` : "check is Not set. Propose a command with oasis.ask_user, then call set_check with it.");
        }
        if (command.trim() === "" || /[\n\r\0]/.test(command)) throw new InputError("command must be one non-empty line");
        await runHandler(deps, ctx, "workspace.update", { workspace: ctx.workspace, checks: { [repoId]: command } });
        return ok(`Set ${repoId} check`, `check for ${repoId} is now: ${command}`);
      }),
  };

  const searchHistoryTool: LeadTool = {
    name: "oasis.search_history",
    description:
      "Search this workspace's whole session log, including everything compaction removed from your context: user messages, your replies, tool calls and their full output, and decisions. " +
      "Every word of the query must appear. Returns matching snippets with the event seq and time.",
    effect: "readOnly",
    schema: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "integer", description: `At most ${MAX_LIMIT}; default ${DEFAULT_LIMIT}.` } },
      required: ["query"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const query = reqStr(o, "query", 500);
        const limit = int(o, "limit", { optional: true, min: 1, max: MAX_LIMIT }) ?? DEFAULT_LIMIT;
        const all = ctx.store.readEvents(ctx.session) as AgentLogEvent[];
        const hits = searchHistory(all, query, limit, (id) => ctx.store.getBlob(id)?.toString("utf8"));
        if (!hits.length) return ok("No matches", `No event in the session log holds every word of "${query}".`);
        return ok(`${hits.length} match${hits.length === 1 ? "" : "es"}`, clip(renderHits(hits)));
      }),
  };

  const recordDecision: LeadTool = {
    name: "oasis.record_decision",
    description:
      "Record a decision the user made that should hold later: a technology, a scope limit, a rule, a rejected option. It goes in the decision log, is listed in every request and in every new worker's brief, and is never summarized away. " +
      "Give the why and the options that were rejected. `source_seq` is the seq of the user messages it came from. Only the user can change or retire a decision.",
    effect: "changesState",
    schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short name, under 80 characters." },
        decision: { type: "string", description: "What was decided, in one or two sentences." },
        why: { type: "string" },
        rejected: { type: "array", items: { type: "string" }, description: "Options the user turned down." },
        source_seq: { type: "array", items: { type: "integer" }, description: "Seq of the user messages the decision came from (oasis.search_history shows seqs). Omit it for the user's latest message." },
      },
      required: ["title", "decision", "why"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const title = reqStr(o, "title", 120);
        const decision = reqStr(o, "decision", 2000);
        const why = reqStr(o, "why", 2000);
        const rejected = strList(o, "rejected", { optional: true });
        if (rejected && (rejected.length > 10 || rejected.some((r) => r.length > 500))) throw new InputError("at most 10 rejected options, 500 characters each");
        const seqs = o.source_seq;
        if (seqs !== undefined && (!Array.isArray(seqs) || seqs.length > 20 || seqs.some((n) => typeof n !== "number" || !Number.isInteger(n)))) throw new InputError("source_seq must be a list of up to 20 integers");
        const all = ctx.store.readEvents(ctx.session) as AgentLogEvent[];
        const users = new Set(all.filter((e) => e.type === "user_message").map((e) => e.seq));
        const bad = ((seqs as number[] | undefined) ?? []).filter((n) => !users.has(n));
        if (bad.length) throw new InputError(`source_seq ${bad.join(", ")} is not a user message of this session (oasis.search_history gives seqs)`);
        const latest = [...all].reverse().find((e) => e.type === "user_message");
        const same = decisionsFrom(all).find((d) => d.status === "active" && d.title.trim().toLowerCase() === title.trim().toLowerCase());
        if (same) return ok(`Already recorded ${same.id}`, `Already recorded as ${same.id}. Only the user can change or retire it.`);
        const id = nextDecisionId(all);
        const e = ctx.store.appendEvent(ctx.session, {
          type: "decision", id, workspace: ctx.workspace, title, decision, why,
          ...(rejected?.length ? { rejected } : {}), ...(seqs && (seqs as number[]).length ? { source_seq: seqs as number[] } : latest && seqs === undefined ? { source_seq: [latest.seq] } : {}),
        });
        deps.bus.emit("event", e);
        return ok(`Recorded decision ${id}: ${title}`, `Recorded as ${id}. It is listed in every request and in each new worker's brief. Only the user can change or retire it.`);
      }),
  };

  const readDecision: LeadTool = {
    name: "oasis.read_decision",
    description: "Read one decision of the decision log in full: what, why, rejected options, source messages and status.",
    effect: "readOnly",
    schema: { type: "object", properties: { id: { type: "string", description: "For example d3." } }, required: ["id"] },
    run: (input, ctx) =>
      guarded(async () => {
        const id = reqStr(asObj(input), "id", 40);
        const d = decisionsFrom(ctx.store.readEvents(ctx.session) as AgentLogEvent[]).find((x) => x.id === id);
        if (!d) throw new InputError(`unknown decision: ${id}`);
        return ok(`${d.id}: ${d.title}`, decisionText(d));
      }),
  };

  return [
    askUser, proposePlan, requestApproval, proposeMemory, envPropose, envRequest, envStatus,
    startWorker, messageWorker, stopWorker, handoff, runCheck,
    listTasks, readTask, readEvidence,
    mergePr, listPrs, setCheck,
    searchHistoryTool, recordDecision, readDecision,
  ];
}
