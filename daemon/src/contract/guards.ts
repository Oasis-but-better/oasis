// Hand-written guards: check required fields and their primitive types, ignore extra fields.
// Each parse function returns a Result and never throws.

import { AGENT_EVENT_TYPES, WORKER_EVENT_TYPES } from "./events.ts";
import type { AgentLogEvent, LogEvent, WorkerLogEvent } from "./events.ts";
import { COMMAND_NAMES, REFRESH_KINDS } from "./commands.ts";
import { PERMISSION_MODES, WORKER_PROVIDERS } from "./common.ts";
import type { Command } from "./commands.ts";
import type { ClientFrame, ServerFrame, TypedCommandFrame } from "./frames.ts";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

type V = (x: unknown) => boolean;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const str = (x: unknown): x is string => typeof x === "string";
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const bool: V = (x) => typeof x === "boolean";
const any: V = () => true;
const opt = (v: V): V => (x) => x === undefined || v(x);
const arr = (v: V): V => (x) => Array.isArray(x) && x.every(v);
const oneOf = (...vals: string[]): V => (x) => typeof x === "string" && vals.includes(x);
const rec = (v: V): V => (x) => isObj(x) && Object.values(x).every(v);
const recOf = (key: V, v: V): V => (x) => isObj(x) && Object.entries(x).every(([k, val]) => key(k) && v(val));
const shape = (fields: Record<string, V>): V => (x) =>
  isObj(x) && Object.entries(fields).every(([k, v]) => v(x[k]));
const nullable = (v: V): V => (x) => x === null || v(x);

const thinkingShape = {
  visibility: opt(oneOf("full", "summary", "hidden", "none")),
  text: opt(str),
  tokens: opt(num),
  duration_ms: opt(num),
  replay: opt(str),
  chars: opt(num),
};
const answerItem = shape({ question: opt(str), pick: opt(num), text: opt(str) });
const provider = oneOf(...WORKER_PROVIDERS);
const permission = oneOf(...PERMISSION_MODES);

// Envelope fields (seq, ts, session, type) are checked separately.
const askQuestion = shape({ question: str, options: arr(str), multi: opt(bool) });

/** `oasis.ask_user` needs 1 to 3 `questions`, or the legacy single `question`. */
function askInputOk(e: Record<string, unknown>): boolean {
  if (e.tool !== "oasis.ask_user") return true;
  const i = e.input as Record<string, unknown>;
  if (i.questions !== undefined) return arr(askQuestion)(i.questions) && (i.questions as unknown[]).length >= 1 && (i.questions as unknown[]).length <= 3;
  return str(i.question);
}

const agentBodies: Record<(typeof AGENT_EVENT_TYPES)[number], V> = {
  user_message: shape({ source: str, text: str, attachments: opt(arr(str)) }),
  turn_started: shape({ runtime: str, model: str, billing: oneOf("api", "subscription"), context_tokens: num, vendor_session: opt(str) }),
  turn_ended: shape({ tokens_in: num, tokens_out: num, cost: opt(num), interrupted: opt(bool), vendor_session: opt(str) }),
  turn_paused: shape({ waiting_for: str }),
  thinking: shape(thinkingShape),
  assistant_text: shape({ text: str }),
  tool_call: (x) => shape({ call: str, tool: str, input: isObj })(x) && askInputOk(x as Record<string, unknown>),
  tool_result: shape({ call: str, ok: bool, bytes: opt(num), preview: opt(str), spill: opt(str) }),
  user_answer: shape({
    ask: str, pick: opt(num), text: opt(str), answers: opt(arr(answerItem)), skipped: opt(bool), source: str,
  }),
  user_action: shape({ action: str, plan: opt(str), pr: opt(num), method: opt(str), repo: opt(str), source: str }),
  compacted: shape({
    reason: oneOf("idle", "size", "manual", "prune"), summary: str, idle_minutes: opt(num),
    tokens_before: num, tokens_after: num, keep_from_seq: opt(num), prune_before_seq: opt(num),
    pruned_results: opt(num), pruned_thinking: opt(num), summary_model: opt(str),
  }),
  decision: shape({
    id: str, workspace: str, title: str, decision: str, why: str, rejected: opt(arr(str)), source_seq: opt(arr(num)),
  }),
  env_requested: shape({ names: arr(str), note: str }),
  env_value_set: shape({ name: str, by: oneOf("app", "mac") }),
  env_value_removed: shape({ name: str }),
  decision_updated: shape({ id: str, status: oneOf("active", "retired"), note: opt(str), source: str }),
  context: shape({
    tasks: arr(shape({ id: num, title: str, status: str })),
    prs: arr(shape({ id: num, task: num, state: str })),
    plan: opt(nullable(shape({ id: str, version: num }))),
    plan_limits: arr(shape({ provider, used: opt(num), resets_at: opt(str), plan: opt(str), account: opt(str) })),
    pending: shape({ asks: arr(str), approvals: arr(str), memory: arr(str) }),
    pushback: opt(oneOf("gentle", "balanced", "firm")),
    vendor_input: opt(str),
  }),
  worker_report: shape({ tasks: arr(num) }),
  error: shape({ code: str, resets_at: opt(str), message: opt(str), resume_at: opt(str), fallback_model: opt(str) }),
};

const workerBodies: Record<(typeof WORKER_EVENT_TYPES)[number], V> = {
  message: shape({ role: oneOf("assistant", "user"), text: str, steer: opt(bool) }),
  thinking: shape(thinkingShape),
  tool_call: shape({
    kind: oneOf("read", "edit", "bash", "search", "web", "other"), target: str, vendor_tool: str, call: opt(str),
  }),
  tool_result: shape({ ok: bool, summary: str, output: opt(str), spill: opt(str), call: opt(str) }),
  check: shape({ command: str, ok: bool, summary: str, output: opt(str) }),
  phase: shape({ phase: oneOf("plan", "build", "check", "pr"), summary: str, provider: opt(provider) }),
  usage: shape({ tokens_in: num, tokens_out: num, limit_state: opt(str) }),
  error: shape({ code: str, resets_at: opt(str), message: opt(str) }),
  approval_needed: shape({ call: str, command: str, reason: opt(str), tried: opt(arr(str)) }),
  pr_opened: shape({ pr: num, repo: str, branch: str, files: num, check: str, touches_ui: opt(bool) }),
  pr_updated: shape({ pr: num, summary: str }),
  provider_error: shape({ provider, code: str, resets_at: opt(str), branch_saved: bool }),
  retry: shape({ attempt: num }),
  checkpoint: shape({ run: num, ref: str, commit: str, parent: str, session: opt(str) }),
  reverted: shape({ run: num, ref: str, saved: str, source: opt(str) }),
  approval_request: shape({
    request: str, kind: oneOf("command", "edit", "permission", "tool"), title: str, reason: opt(str),
    scopes: arr(oneOf("once", "session", "always")),
  }),
  approval_answer: shape({
    request: str, decision: oneOf("approve", "deny"), scope: opt(oneOf("once", "session", "always")), note: opt(str), source: opt(str),
  }),
  interrupted: shape({ source: opt(str) }),
  evidence: shape({
    kind: oneOf("screenshot", "recording", "log"), caption: str, seconds: opt(num), file: opt(str),
  }),
};

const SESSION = /^(agent|worker):.+/;

function envelope(x: unknown): string | null {
  if (!isObj(x)) return "not an object";
  if (!num(x.seq)) return "seq must be a number";
  if (!str(x.ts)) return "ts must be a string";
  if (!str(x.session) || !SESSION.test(x.session)) return "session must be agent:<id> or worker:<id>";
  if (!str(x.type)) return "type must be a string";
  return null;
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/** Parse a session-log line. The session prefix picks the agent or worker union. */
export function parseLogEvent(x: unknown): Result<LogEvent> {
  const bad = envelope(x);
  if (bad) return fail(bad);
  const e = x as Record<string, unknown>;
  const type = e.type as string;
  const isAgent = (e.session as string).startsWith("agent:");
  const bodies: Record<string, V> = isAgent ? agentBodies : workerBodies;
  const guard = Object.hasOwn(bodies, type) ? bodies[type] : undefined;
  if (!guard) return fail(`unknown ${isAgent ? "agent" : "worker"} event type: ${type}`);
  if (!guard(e)) return fail(`invalid ${type} event`);
  return { ok: true, value: e as unknown as LogEvent };
}

export function parseAgentEvent(x: unknown): Result<AgentLogEvent> {
  const r = parseLogEvent(x);
  if (!r.ok) return r;
  return r.value.session.startsWith("agent:") ? { ok: true, value: r.value as AgentLogEvent } : fail("not an agent event");
}

export function parseWorkerEvent(x: unknown): Result<WorkerLogEvent> {
  const r = parseLogEvent(x);
  if (!r.ok) return r;
  return r.value.session.startsWith("worker:")
    ? { ok: true, value: r.value as WorkerLogEvent }
    : fail("not a worker event");
}

/** Args guards, one per command. */
const commandArgs: Record<Command["cmd"], V> = {
  "chat.send": shape({ workspace: str, text: str, attachments: opt(arr(str)) }),
  "ask.answer": shape({ workspace: str, call: str, answers: opt(arr(answerItem)), skipped: opt(bool) }),
  "approval.allow": shape({ task: num, call: str }),
  "approval.deny": shape({ task: num, call: str, note: opt(str) }),
  "task.note": shape({ task: num, text: str }),
  "task.approve": shape({ task: num, request: str, scope: opt(oneOf("once", "session", "always")) }),
  "task.deny": shape({ task: num, request: str, note: opt(str) }),
  "task.steer": shape({ task: num, text: str }),
  "task.interrupt": shape({ task: num }),
  "pr.request_changes": shape({
    pr: num, note: str, provider: opt(provider),
    line_comments: opt(arr(shape({ path: str, line: num, code: opt(str), text: str }))),
  }),
  "plan.start": shape({ plan: str, version: num, model: opt(str), permission: opt(permission) }),
  "task.retry": shape({ task: num, note: opt(str), model: opt(str), permission: opt(permission) }),
  "task.stop": shape({ task: num }),
  "pr.merge": shape({ pr: num, method: opt(oneOf("squash", "merge", "rebase")) }),
  "pr.close": shape({ pr: num }),
  "session.compact": shape({ workspace: str }),
  "decision.update": shape({ workspace: str, id: str, status: oneOf("active", "retired"), note: opt(str) }),
  "workspace.create": shape({
    name: str, agent_provider: str, agent_model: opt(str), worker_provider: provider,
    source: (x) =>
      isObj(x) &&
      ((x.kind === "github" && arr(str)(x.repos)) ||
        (x.kind === "new" && str(x.repo)) ||
        (x.kind === "folder" && str(x.path))),
  }),
  "workspace.update": shape({
    workspace: str, memory: opt(arr(str)), agent_provider: opt(str), agent_model: opt(str), worker_provider: opt(provider), worker_models: opt(recOf(provider, (v) => v === null || str(v))),
    context_limit: opt((v) => v === null || num(v)),
    checks: opt(rec((v) => v === null || str(v))),
  }),
  "workspace.archive": shape({ workspace: str, workers: oneOf("stop", "finish") }),
  "workspace.restore": shape({ workspace: str }),
  "workspace.delete": shape({ workspace: str, force: opt(bool) }),
  "repo.add": shape({ workspace: str, repo: str }),
  "repo.remove": shape({ workspace: str, repo: str }),
  "settings.update": shape({
    user_name: opt(str), merge_method: opt(oneOf("merge", "squash", "rebase")),
    pushback: opt(oneOf("gentle", "balanced", "firm")), agent_provider: opt(str), agent_model: opt(str),
    worker_provider: opt(provider), auto_rebase: opt(bool), max_workers: opt(num), lead_can_merge: opt(bool), push_enabled: opt(bool),
    keep_awake: opt(oneOf("off", "while_working", "always")), keep_awake_on_battery: opt(bool),
    context_limit: opt((v) => v === null || num(v)),
    worker_models: opt(recOf(provider, (v) => v === null || str(v))),
    compact_prune_ratio: opt(num), compact_summary_ratio: opt(num), compact_keep_turns: opt(num), compact_keep_tokens: opt(num),
    compact_model: opt((v) => v === null || str(v)), decisions_export: opt(bool),
    compact_idle_min_tokens: opt(num), compact_idle_mode: opt(oneOf("before_cache_expiry", "on_return", "never")),
    lead_fallback_model: opt((v) => v === null || str(v)),
    worker_homes: opt(recOf(provider, (v) => v === null || str(v))),
    worker_efforts: opt(recOf(provider, (v) => v === null || str(v))),
    claude_runtime: opt(oneOf("sdk", "print")),
  }),
  "provider.connect": shape({ provider: str }),
  "provider.disconnect": shape({ provider: str }),
  "apikey.set": shape({ provider: str, key: str }),
  "apikey.remove": shape({ provider: str }),
  "push.register": shape({ token: str, environment: oneOf("development", "production") }),
  "push.configure": shape({ key: opt(str), key_id: opt(str), team_id: opt(str), bundle_id: opt(str), sandbox: opt(bool), remove: opt(bool) }),
  "pr.diff": shape({ pr: num }),
  "repo.overview": shape({ workspace: str, repo: str, fresh: opt(bool) }),
  "repo.prs": shape({ workspace: str, repo: str, state: oneOf("open", "merged", "closed"), cursor: opt(str), fresh: opt(bool) }),
  "pr.view": shape({ workspace: str, repo: str, number: num, fresh: opt(bool) }),
  "task.transcript": shape({ task: num }),
  "fs.list": shape({ workspace: str, path: str, hidden: opt(bool) }),
  "fs.read": shape({ workspace: str, path: str, offset: opt(num) }),
  "repo.graph": shape({ workspace: str, repo: str, cursor: opt(str), fresh: opt(bool) }),
  "repo.commit": shape({ workspace: str, repo: str, sha: str }),
  "task.run_diff": shape({ task: num, run: num }),
  "task.revert": shape({ task: num, run: num }),
  "evidence.get": shape({ pr: num, item: opt(str) }),
  "attachment.upload": shape({ id: str, name: str, type: str }),
  "device.revoke": shape({ device: str }),
  "refresh": shape({ what: opt(arr(oneOf(...REFRESH_KINDS))) }),
  "env.list": shape({ workspace: str }),
  "env.set": shape({ workspace: str, name: str, value: str, confirm: opt(bool), by: opt(oneOf("app", "mac")) }),
  "env.remove": shape({ workspace: str, name: str }),
  "env.approve": shape({ workspace: str, repo: str, kind: oneOf("profile", "setup"), name: opt(str), hash: str }),
  "env.check": shape({ workspace: str }),
  "env.run": shape({ profile: opt(str), repo: opt(str), stop: opt(bool), setup: opt(bool), cwd: opt(str), workspace: opt(str) }),
  "dictation.start": shape({ id: str }),
  "dictation.stop": shape({ id: str }),
};

/** Parse a `{type:"command", id, cmd, args}` frame. */
export function parseCommandFrame(x: unknown): Result<TypedCommandFrame> {
  if (!isObj(x) || x.type !== "command") return fail("not a command frame");
  if (!str(x.id) || x.id === "") return fail("command id must be a non-empty string");
  if (!str(x.cmd) || !(COMMAND_NAMES as readonly string[]).includes(x.cmd)) return fail(`unknown command: ${String(x.cmd)}`);
  if (!commandArgs[x.cmd as Command["cmd"]](x.args)) return fail(`invalid args for ${x.cmd}`);
  return { ok: true, value: x as unknown as TypedCommandFrame };
}

function parseJson(text: string): Result<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return fail("invalid JSON");
  }
}

/** Parse a frame the app sent (text or already-parsed JSON). */
export function parseClientFrame(input: unknown): Result<ClientFrame> {
  let x = input;
  if (typeof input === "string") {
    const j = parseJson(input);
    if (!j.ok) return j;
    x = j.value;
  }
  if (!isObj(x)) return fail("frame must be an object");
  switch (x.type) {
    case "hello":
      return shape({ token: opt(str), app_version: str, cursors: rec(num) })(x)
        ? { ok: true, value: x as unknown as ClientFrame }
        : fail("invalid hello frame");
    case "pair":
      return shape({ code: str, device: str })(x)
        ? { ok: true, value: x as unknown as ClientFrame }
        : fail("invalid pair frame");
    case "command":
      return parseCommandFrame(x);
    default:
      return fail(`unknown client frame type: ${String(x.type)}`);
  }
}

const isEntity = oneOf("workspace", "task", "pr", "plan", "plan_limit", "setting", "pr_diff", "transcript", "evidence", "run_diff", "lead_catalog", "worker_cli", "tool", "stats", "repo_overview", "repo_prs", "gh_pr", "env", "fs_dir", "fs_file", "repo_graph", "repo_commit");

/** Parse a frame the daemon sent. Snapshot bodies are checked for their top-level keys only. */
export function parseServerFrame(input: unknown): Result<ServerFrame> {
  let x = input;
  if (typeof input === "string") {
    const j = parseJson(input);
    if (!j.ok) return j;
    x = j.value;
  }
  if (!isObj(x)) return fail("frame must be an object");
  const ok = (v: boolean, name: string): Result<ServerFrame> =>
    v ? { ok: true, value: x as unknown as ServerFrame } : fail(`invalid ${name} frame`);
  switch (x.type) {
    case "snapshot":
      return ok(
        shape({
          machine: isObj, workspaces: arr(any), tasks: arr(any), prs: arr(any), plans: arr(any),
          plan_limits: arr(any), usage: isObj, settings: isObj, peers: opt(arr(any)), env: opt(any),
        })(x),
        "snapshot",
      );
    case "event": {
      if (!isObj(x.event)) return fail("invalid event frame");
      const r = parseLogEvent(x.event);
      return r.ok ? ok(true, "event") : r;
    }
    case "state":
      return ok(shape({ entity: isEntity, id: str, value: any })(x) && "value" in x, "state");
    case "ack":
      return ok(shape({ id: str, ok: bool, error: opt(str), result: opt(any) })(x), "ack");
    case "dictation":
      return ok(
        shape({ id: str })(x) &&
          [x.draft, x.final, x.error].filter((v) => v !== undefined).length === 1 &&
          (str(x.draft) || str(x.final) || str(x.error)),
        "dictation",
      );
    case "run":
      return ok(shape({ id: str, chunk: str })(x), "run");
    case "delta":
      return ok(shape({ session: str, turn: num, text: str })(x), "delta");
    case "paired":
      return ok(
        shape({ token: str, machine: shape({ id: str, model: str, version: str }) })(x),
        "paired",
      );
    case "error":
      return ok(shape({ code: str, message: opt(str) })(x), "error");
    default:
      return fail(`unknown server frame type: ${String(x.type)}`);
  }
}
