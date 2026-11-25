// Codex adapter. Stream: `codex exec --json --sandbox workspace-write < /dev/null` (recorded 2026-11-21, CLI 0.147.0).
//
// Settled while building:
//  - Context limit: `-c model_auto_compact_token_limit=<tokens>` (config key; `codex exec` has no dedicated flag).
//  - `codex exec resume <thread_id>` takes no `--sandbox`: the adapter passes `-c sandbox_mode="workspace-write"` instead.
//  - Items seen live: `agent_message`, `command_execution`, `file_change` (with `changes[{path, kind}]`).
//    Usage only on `turn.completed`, now with `cache_write_input_tokens` as well.
//  - Plan limits are not in the stream: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` holds `event_msg` /
//    `token_count` lines whose payload has `rate_limits.primary|secondary {used_percent, window_minutes, resets_at}`.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PlanLimit, ToolKind, WorkerCapabilities, WorkerEvent } from "../contract/index.ts";
import { CODEX_EXEC_CAPS } from "./capabilities.ts";
import { modelArgs } from "./model.ts";
import { StreamAdapter, type LaunchInput } from "./streamAdapter.ts";
import type { AdapterDeps, Blocked, LineMapper, RunOutcome } from "./types.ts";
import { AUTH_TEXT, BLOCKED_TEXT, LIMIT_TEXT, firstLine, packOutput, toolKind, type BlobWriter } from "./util.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** `/bin/zsh -lc "cmd"` → `cmd`. */
export function unwrapShell(command: string): string {
  const m = /^(?:\/\S*\/)?(?:ba|z|da)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/.exec(command.trim());
  if (!m) return command;
  return (m[2] as string).replace(/\\"/g, '"').replace(/'"'"'/g, "'");
}

export class CodexMapper implements LineMapper {
  private thread: string | undefined;
  private started = new Set<string>();
  private calls = new Map<string, string>();
  private candidates: Blocked[] = [];
  private tail: Blocked | null = null;
  private summary = "";
  private finished = false;
  private failed = false;
  private failure: string | undefined;
  private ended = false;

  constructor(private readonly opts: { putBlob?: BlobWriter } = {}) {}

  sessionId(): string | undefined {
    return this.thread;
  }

  limits(): PlanLimit[] {
    return [];
  }

  outcome(): Omit<RunOutcome, "stopped"> {
    return {
      finished: this.finished,
      summary: this.summary,
      blocked: this.blockedList(),
      failed: this.failed,
      ...(this.failure ? { failure: this.failure } : {}),
    };
  }

  private blockedList(): Blocked[] {
    if (!this.tail) return [];
    const t = this.tail;
    return [{ ...t, tried: this.candidates.map((c) => c.command).filter((c) => c !== t.command) }];
  }

  map(line: string): WorkerEvent[] {
    let o: Json;
    try {
      o = obj(JSON.parse(line));
    } catch {
      return [];
    }
    switch (str(o.type)) {
      case "thread.started":
        this.thread = str(o.thread_id) || this.thread;
        return [];
      case "item.started":
        return this.item(obj(o.item), false);
      case "item.completed":
        return this.item(obj(o.item), true);
      case "turn.completed":
        return this.turnDone(o);
      case "turn.failed":
        return this.fail(str(obj(o.error).message) || "turn failed");
      case "error":
        return this.fail(str(o.message) || "error");
      default:
        return [];
    }
  }

  private fail(message: string): WorkerEvent[] {
    if (this.failed) return [];
    const code = AUTH_TEXT.test(message) ? "auth" : LIMIT_TEXT.test(message) ? "rate_limit" : "error";
    this.failed = true;
    this.failure = code;
    return [
      { type: "provider_error", provider: "codex", code, branch_saved: true },
      { type: "error", code, message: firstLine(message, 300) },
    ];
  }

  private turnDone(o: Json): WorkerEvent[] {
    this.finished = !this.failed;
    const u = obj(o.usage);
    return [{
      type: "usage",
      tokens_in: num(u.input_tokens),
      tokens_out: num(u.output_tokens) + num(u.reasoning_output_tokens),
    }];
  }

  private item(it: Json, done: boolean): WorkerEvent[] {
    const id = str(it.id);
    const type = str(it.type);
    const out: WorkerEvent[] = [];
    if (type === "agent_message") {
      if (!done) return [];
      const text = str(it.text);
      this.summary = text;
      out.push({ type: "message", role: "assistant", text });
      // A refusal is text, not an item: the command never ran.
      if (BLOCKED_TEXT.test(text) && /not permitted|refus|not allowed|blocked|policy/i.test(text)) {
        const cmd = /`([^`]+)`/.exec(text)?.[1] ?? firstLine(text, 200);
        const b: Blocked = { command: cmd, reason: firstLine(text, 300), call: id };
        this.candidates.push(b);
        this.tail = b;
      } else {
        this.tail = null;
      }
      return out;
    }
    if (type === "reasoning") {
      if (!done) return [];
      const text = str(it.text);
      return [{ type: "thinking", visibility: text ? "summary" : "hidden", ...(text ? { text } : {}) }];
    }

    const { kind, target, vendor } = describe(it, type);
    if (!this.started.has(id)) {
      this.started.add(id);
      this.calls.set(id, target);
      out.push({ type: "tool_call", kind, target, vendor_tool: vendor, call: id });
    }
    if (!done) return out;

    const status = str(it.status);
    let ok = status === "completed";
    let text = str(it.aggregated_output) || str(it.output);
    let summary: string;
    if (type === "command_execution") {
      const code = typeof it.exit_code === "number" ? it.exit_code : null;
      ok = code === 0;
      summary = `exit ${code ?? "?"}${text ? ` · ${firstLine(text, 100)}` : ""}`;
      if (!ok && BLOCKED_TEXT.test(text)) {
        const b: Blocked = { command: target, reason: firstLine(text, 300), call: id };
        this.candidates.push(b);
        this.tail = b;
      } else if (ok) this.tail = null;
    } else if (type === "file_change") {
      summary = `${status || "done"}: ${target}`;
      if (ok) this.tail = null;
    } else {
      text ||= JSON.stringify(it);
      summary = `${status || "done"}: ${firstLine(target || vendor, 100)}`;
    }
    out.push({ type: "tool_result", ok, summary, ...packOutput(text, this.opts.putBlob), call: id });
    return out;
  }

  end(): WorkerEvent[] {
    if (this.ended) return [];
    this.ended = true;
    if (this.failed) return [];
    return this.blockedList().map((b) => ({
      type: "approval_needed" as const,
      call: b.call ?? "blocked",
      command: b.command,
      reason: b.reason,
      ...(b.tried && b.tried.length > 0 ? { tried: b.tried } : {}),
    }));
  }
}

function describe(it: Json, type: string): { kind: ToolKind; target: string; vendor: string } {
  if (type === "command_execution") return { kind: "bash", target: unwrapShell(str(it.command)), vendor: type };
  if (type === "file_change") {
    const changes = Array.isArray(it.changes) ? it.changes.map((c) => str(obj(c).path)).filter(Boolean) : [];
    return { kind: "edit", target: changes.join(", "), vendor: type };
  }
  if (type === "web_search") return { kind: "web", target: str(it.query), vendor: type };
  if (type === "mcp_tool_call") {
    const name = `${str(it.server)}.${str(it.tool)}`;
    return { kind: toolKind(str(it.tool)), target: name, vendor: type };
  }
  // Unknown items still show.
  return { kind: "other", target: str(it.text) || str(it.command) || type, vendor: type };
}

// ---- Plan limits ----

const WINDOW_LABELS: Record<number, string> = { 300: "5h", 10080: "weekly", 43200: "30d" };

function windowLabel(minutes: number): string {
  return WINDOW_LABELS[minutes] ?? (minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`);
}

/** Last `rate_limits` of one rollout file's text, as a PlanLimit; null when there is none. */
export function parseRolloutLimits(text: string, readAt: Date): PlanLimit | null {
  let found: Json | null = null;
  let plan = "";
  for (const line of text.split("\n")) {
    if (!line.includes("rate_limits")) continue;
    try {
      const rl = obj(obj(obj(JSON.parse(line)).payload).rate_limits);
      if (rl.primary || rl.secondary) {
        found = rl;
        plan = str(rl.plan_type);
      }
    } catch {
      /* partial line at the end of a live file */
    }
  }
  if (!found) return null;
  const windows: PlanLimit["windows"] = [];
  for (const key of ["primary", "secondary"]) {
    const w = obj(found[key]);
    if (typeof w.used_percent !== "number") continue;
    windows.push({
      window: windowLabel(num(w.window_minutes)),
      used: Math.min(1, Math.max(0, w.used_percent / 100)),
      resets_at: new Date(num(w.resets_at) * 1000).toISOString(),
    });
  }
  const planName = plan ? plan.split(/[_\s-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") : "";
  return windows.length > 0 ? { provider: "codex", ...(planName ? { plan: planName } : {}), windows, read_at: readAt.toISOString() } : null;
}

function newestRollout(root: string): string | null {
  let best: { path: string; mtime: number } | null = null;
  const walk = (dir: string, depth: number) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (name.isFile() && /^rollout-.*\.jsonl$/.test(name.name)) {
        const m = statSync(p).mtimeMs;
        if (!best || m > best.mtime) best = { path: p, mtime: m };
      }
    }
  };
  walk(root, 0);
  return (best as { path: string } | null)?.path ?? null;
}

/** Reads Codex plan windows from the newest rollout file. `sessionsDir` is injectable. */
export function createCodexLimitReader(opts: { sessionsDir?: string | (() => string); now?: () => Date } = {}) {
  const dir = opts.sessionsDir;
  return {
    provider: "codex" as const,
    async read(): Promise<PlanLimit[]> {
      // A function: `worker_homes` (CODEX_HOME) can change while the daemon runs.
      const root = typeof dir === "function" ? dir() : dir ?? join(homedir(), ".codex", "sessions");
      if (!existsSync(root)) return [];
      const file = newestRollout(root);
      if (!file) return [];
      const lim = parseRolloutLimits(readFileSync(file, "utf8"), (opts.now ?? (() => new Date()))());
      return lim ? [lim] : [];
    },
  };
}

// ---- Adapter ----

export class CodexAdapter extends StreamAdapter {
  readonly provider = "codex" as const;
  protected defaultBin = "codex";

  capabilities(): WorkerCapabilities {
    return CODEX_EXEC_CAPS;
  }
  private readonly limitReader: ReturnType<typeof createCodexLimitReader>;

  constructor(deps: AdapterDeps & { sessionsDir?: string | (() => string) }) {
    super(deps);
    this.limitReader = createCodexLimitReader({ sessionsDir: deps.sessionsDir, now: () => (deps.clock ?? { now: () => new Date() }).now() });
  }

  protected createMapper(): LineMapper {
    return new CodexMapper({ putBlob: this.deps.putBlob });
  }

  protected buildArgs(i: LaunchInput): string[] {
    const cfg: string[] = modelArgs("codex", i.spec.model);
    if (i.spec.contextLimit) cfg.push("-c", `model_auto_compact_token_limit=${Math.round(i.spec.contextLimit)}`);
    if (i.resume) {
      return ["exec", "resume", "--json", "-c", 'sandbox_mode="workspace-write"', ...cfg, i.resume, i.prompt];
    }
    return ["exec", "--json", "--sandbox", "workspace-write", ...cfg, i.prompt];
  }

  async readLimits(): Promise<PlanLimit[]> {
    return this.limitReader.read();
  }
}
