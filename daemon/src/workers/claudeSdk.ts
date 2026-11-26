// Claude Code through the Agent SDK (`@anthropic-ai/claude-agent-sdk` `query()` with streaming input), the default
// runtime for Claude Code workers. `claude -p` (claude.ts) stays as the fallback (`claude_runtime: "print"`).
//
// One `query()` per session: its prompt is an input queue. A turn is one user message; a steer is another user message
// pushed while the turn runs (Claude Code answers each with its own `result`, so the turn ends when every message has
// one). The SDK's messages have the stream-json shape, so `ClaudeMapper` maps them as it maps `claude -p` lines.
//
// Kept from the `-p` launch: the sandbox settings (writes limited to the cwd and `writableRoots`), the user's own
// settings (user, project and local), and the per-account `CLAUDE_CONFIG_DIR` (through `env`). The SDK starts the installed `claude` binary with
// the allowlisted environment only.
//
// Not run against the real CLI: the Claude account is at its weekly limit, so the tests drive a fake `query()` that
// replays the recorded `claude -p` stream (same message shapes).

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Options, PermissionResult, PermissionUpdate, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode, PlanLimit, WorkerCapabilities } from "../contract/index.ts";
import { Channel } from "./channel.ts";
import { skillsHome } from "../skills/skills.ts";

const skillsDir = (): string => skillsHome(process.env.OASIS_USER_HOME ?? homedir());
import { CLAUDE_SDK_CAPS } from "./capabilities.ts";
import { ClaudeMapper, devSandbox } from "./claude.ts";
import { buildEnv } from "./process.ts";
import {
  type AgentRuntime, type RuntimeRequest, type RuntimeSession, type RuntimeSink, type SessionAnswer, type SessionSpec,
  type TurnOptions, failureCode, failureEvents,
} from "./runtime.ts";
import type { BlobWriter } from "./util.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The part of the SDK's `Query` the runtime uses. */
export interface QueryLike extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  setModel?(model?: string): Promise<void>;
  close?(): void;
}

export type QueryFn = (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

/** The SDK's own `query`, loaded on first use (keeps it out of start-up for daemons that never run Claude workers). */
const sdkQuery: QueryFn = (() => {
  let mod: Promise<{ query: QueryFn }> | undefined;
  return (p) => {
    mod ??= import("@anthropic-ai/claude-agent-sdk") as unknown as Promise<{ query: QueryFn }>;
    // A Query is both the iterator and the control surface; hand out a proxy that waits for the module.
    let real: QueryLike | undefined;
    const ready = mod.then((m) => (real = m.query(p)));
    return {
      async *[Symbol.asyncIterator]() {
        yield* await ready;
      },
      interrupt: async () => (await ready).interrupt(),
      setModel: async (model?: string) => (await ready).setModel?.(model),
      close: () => void ready.then(() => real?.close?.()),
    };
  };
})();

/** Our modes in the SDK's terms. `auto` keeps today's behavior (the auto classifier); `full` drops the sandbox too. */
export function sdkPermissionMode(mode: PermissionMode): NonNullable<Options["permissionMode"]> {
  return mode === "approval-required" ? "default" : mode === "auto-edits" ? "acceptEdits" : mode === "full" ? "bypassPermissions" : "auto";
}

/** Sandbox on, writes limited to the cwd plus `writableRoots` (as `sandboxSettings` in claude.ts). */
export function sdkSandbox(writableRoots: readonly string[] = [], readOnly = false): object {
  const s = devSandbox(writableRoots).sandbox;
  // Read-only (the lead): every command goes through `canUseTool`, even sandboxed ones.
  return { sandbox: { ...s, autoAllowBashIfSandboxed: !readOnly } };
}

/** Claude Code's tools that change files. */
export const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;

/** What a tool call asks for, for the approval card. */
export function describeTool(tool: string, input: Json): Pick<RuntimeRequest, "kind" | "title"> {
  if (tool === "Bash") return { kind: "command", title: str(input.command) || "Bash" };
  if ((EDIT_TOOLS as readonly string[]).includes(tool)) return { kind: "edit", title: str(input.file_path) || str(input.notebook_path) || tool };
  if (tool === "AskUserQuestion") return { kind: "question", title: "Asks a question" };
  const arg = str(input.url) || str(input.path) || str(input.pattern) || str(input.query);
  return { kind: "tool", title: arg ? `${tool} ${arg}` : `${tool} ${JSON.stringify(input).slice(0, 200)}` };
}

/** The installed `claude` on PATH (the SDK's bundled one would ignore which CLI the user signed in). */
export function findOnPath(bin: string, path = process.env.PATH ?? ""): string | undefined {
  if (bin.includes("/")) return existsSync(bin) ? bin : undefined;
  for (const dir of path.split(":")) {
    if (dir && existsSync(join(dir, bin))) return join(dir, bin);
  }
  return undefined;
}

interface Pending {
  resolve(r: PermissionResult): void;
  input: Json;
  suggestions?: PermissionUpdate[];
}

export interface ClaudeSdkDeps {
  /** Injected in tests: a fake that replays recorded messages. */
  query?: QueryFn;
  /** Binary to run. Default `claude` from PATH. */
  bin?: string;
  putBlob?: BlobWriter;
  now?: () => Date;
}

export class ClaudeSdkRuntime implements AgentRuntime {
  readonly provider = "claude-code" as const;
  private lastLimits: PlanLimit[] = [];

  constructor(private readonly deps: ClaudeSdkDeps = {}) {}

  capabilities(): WorkerCapabilities {
    return CLAUDE_SDK_CAPS;
  }

  async readLimits(): Promise<PlanLimit[]> {
    return this.lastLimits;
  }

  open(spec: SessionSpec, sink: RuntimeSink): RuntimeSession {
    const runtime = this;
    const input = new Channel<SDKUserMessage>();
    const pending = new Map<string, Pending>();
    let session: string | undefined = spec.resume;
    let alive = true;
    let mapper = null as ClaudeMapper | null;
    let inputs = 0;
    let results = 0;
    let interrupting = false;
    let model = spec.model;

    const user = (text: string): SDKUserMessage => ({
      type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, origin: { kind: "human" },
    } as SDKUserMessage);

    const canUseTool = async (tool: string, toolInput: Record<string, unknown>, o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; toolUseID?: string }): Promise<PermissionResult> => {
      const id = o.toolUseID || randomUUID();
      const d = describeTool(tool, toolInput);
      const hasSession = (o.suggestions ?? []).some((s) => (s as { destination?: string }).destination === "session");
      return new Promise<PermissionResult>((resolve) => {
        pending.set(id, { resolve, input: toolInput, ...(o.suggestions ? { suggestions: o.suggestions } : {}) });
        o.signal.addEventListener("abort", () => {
          if (pending.delete(id)) resolve({ behavior: "deny", message: "Cancelled." });
        });
        sink({ kind: "request", request: { id, kind: d.kind, title: d.title, scopes: hasSession ? ["once", "session"] : ["once"] } });
      });
    };

    const full = spec.permission === "full";
    const options: Options = {
      cwd: spec.cwd,
      env: buildEnv(spec.env),
      permissionMode: sdkPermissionMode(spec.permission),
      ...(full ? { allowDangerouslySkipPermissions: true } : { settings: sdkSandbox(spec.writableRoots, spec.readOnly) as Options["settings"] }),
      ...(spec.readOnly ? { disallowedTools: [...EDIT_TOOLS] } : {}),
      // The user's own Claude Code setup (hooks, skills, plugins, MCP servers, CLAUDE.md) loads as in their terminal. Oasis adds its
      // sandbox settings and MCP server on top; flag settings win over the user's where they overlap.
      settingSources: ["user", "project", "local"],
      // The Oasis skills package (daemon/playbooks.md): readable without a prompt, by the lead and every worker.
      ...(existsSync(skillsDir()) ? { additionalDirectories: [realpathSync(skillsDir())] } : {}),
      canUseTool: canUseTool as Options["canUseTool"],
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort as Options["effort"] } : {}),
      ...(spec.resume ? { resume: spec.resume } : {}),
      ...(spec.contextLimit ? { extraArgs: { autocompact: String(Math.min(1_000_000, Math.max(100_000, Math.round(spec.contextLimit)))) } } : {}),
      ...(spec.mcpServers?.length
        ? { mcpServers: Object.fromEntries(spec.mcpServers.map((m) => [m.name, { type: "stdio" as const, command: m.command, args: m.args ?? [], env: m.env ?? {} }])) }
        : {}),
      ...((): Partial<Options> => {
        const path = findOnPath(this.deps.bin ?? "claude", buildEnv(spec.env).PATH);
        return path ? { pathToClaudeCodeExecutable: path } : {};
      })(),
    };
    const q = (this.deps.query ?? sdkQuery)({ prompt: input, options });

    const endTurn = () => {
      const m = mapper;
      mapper = null;
      inputs = 0;
      results = 0;
      interrupting = false;
      if (!m) return;
      for (const ev of m.end()) sink({ kind: "event", event: ev });
      const lim = m.limits();
      if (lim.length > 0) {
        runtime.lastLimits = lim;
        sink({ kind: "limits", limits: lim });
      }
      sink({ kind: "turn_end", outcome: m.outcome() });
    };

    void (async () => {
      let error: string | undefined;
      try {
        for await (const raw of q) {
          const msg = obj(raw);
          const line = JSON.stringify(raw);
          spec.raw?.(line);
          const sid = str(msg.session_id);
          if (sid && sid !== session) {
            session = sid;
            sink({ kind: "session", id: sid });
          }
          const isResult = str(msg.type) === "result";
          if (isResult) results += 1;
          // The interrupt's own result is an error by design: the turn just ends.
          if (!(isResult && interrupting) && mapper) {
            for (const ev of mapper.map(line)) sink({ kind: "event", event: ev });
          }
          if (isResult && results >= inputs) endTurn();
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        if (mapper && !interrupting) for (const ev of failureEvents("claude-code", error)) sink({ kind: "event", event: ev });
      }
      alive = false;
      for (const p of pending.values()) p.resolve({ behavior: "deny", message: "The session ended." });
      pending.clear();
      if (mapper) {
        const m = mapper;
        mapper = null;
        const o = m.outcome();
        sink({ kind: "turn_end", outcome: error && !interrupting && !o.failed ? { ...o, failed: true, failure: failureCode(error) } : o });
      }
      sink({ kind: "closed", ...(error ? { error } : {}) });
    })();

    return {
      async startTurn(text: string, opts?: TurnOptions) {
        if (!alive) throw new Error("the Claude Code session has ended");
        if (opts?.model !== undefined && opts.model !== model && q.setModel) {
          await q.setModel(opts.model);
          model = opts.model;
        }
        mapper = new ClaudeMapper({ ...(runtime.deps.putBlob ? { putBlob: runtime.deps.putBlob } : {}), ...(runtime.deps.now ? { now: runtime.deps.now } : {}) });
        inputs = 1;
        results = 0;
        input.push(user(text));
      },
      async steer(text: string) {
        if (!mapper) throw new Error("no turn is running");
        inputs += 1;
        input.push(user(text));
      },
      async interrupt() {
        if (!mapper) return;
        interrupting = true;
        await q.interrupt();
      },
      async respond(request: string, answer: SessionAnswer) {
        const p = pending.get(request);
        if (!p) throw new Error(`no request ${request} is waiting`);
        pending.delete(request);
        if (answer.decision === "approve") {
          const keep = answer.scope !== "once" ? (p.suggestions ?? []).filter((s) => (s as { destination?: string }).destination === "session") : [];
          p.resolve({ behavior: "allow", updatedInput: p.input, ...(keep.length ? { updatedPermissions: keep } : {}) });
        } else if (answer.decision === "deny") {
          p.resolve({ behavior: "deny", message: answer.note?.trim() || "The user denied this." });
        } else {
          const text = Object.entries(answer.answers).map(([k, v]) => `${k}: ${v}`).join("\n");
          p.resolve({ behavior: "deny", message: `The user answered instead of running the tool:\n${text}` });
        }
      },
      async close() {
        alive = false;
        input.close();
        q.close?.();
      },
      sessionId: () => session,
      alive: () => alive,
    };
  }
}
