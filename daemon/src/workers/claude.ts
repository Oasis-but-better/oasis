// Claude Code adapter. Stream: `claude -p --output-format stream-json --verbose` (recorded 2026-11-21, CLI 2.1.302).
//
// Settled while building (daemon/workers.md checks):
//  - Sandbox settings key: `sandbox.enabled` (also `failIfUnavailable`, `allowUnsandboxedCommands`,
//    `autoAllowBashIfSandboxed`, `filesystem.allowWrite`), passed with `--settings <file>`. Writes default to the cwd.
//  - `result.permission_denials` is `[]` when nothing was refused. A refusal is `{tool_name, tool_use_id, tool_input}`
//    in the SDK schema (a non-empty list has not been seen live); the mapper reads it and also the tool_result text.
//  - Context limit: `--autocompact <tokens>` (100k to 1M; "500k" or "200000").

import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PlanLimit, ToolKind, WorkerCapabilities, WorkerEvent } from "../contract/index.ts";
import { CLAUDE_PRINT_CAPS } from "./capabilities.ts";
import { modelArgs } from "./model.ts";
import { StreamAdapter, type LaunchInput } from "./streamAdapter.ts";
import type { AdapterDeps, Blocked, LineMapper, RunOutcome } from "./types.ts";
import { AUTH_TEXT, BLOCKED_TEXT, LIMIT_TEXT, firstLine, packOutput, toolKind, type BlobWriter } from "./util.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export interface ClaudeMapperOptions {
  putBlob?: BlobWriter;
  now?: () => Date;
}

export class ClaudeMapper implements LineMapper {
  private session: string | undefined;
  private plan: PlanLimit[] = [];
  private limitStatus: string | undefined;
  private calls = new Map<string, { kind: ToolKind; target: string }>();
  private candidates: Blocked[] = [];
  private tail: Blocked | null = null;
  private summary = "";
  private lastText = "";
  private finished = false;
  private failed = false;
  private failure: string | undefined;
  private limitSeen = false;
  private toolCalls = 0;
  private thinkingEvents = 0;
  private pendingThinkingTokens: number | undefined;
  private denials: Blocked[] = [];
  private ended = false;

  constructor(private readonly opts: ClaudeMapperOptions = {}) {}

  sessionId(): string | undefined {
    return this.session;
  }

  limits(): PlanLimit[] {
    return this.plan;
  }

  outcome(): Omit<RunOutcome, "stopped"> {
    return {
      finished: this.finished,
      summary: this.summary || this.lastText,
      blocked: this.blockedList(),
      failed: this.failed,
      ...(this.failure ? { failure: this.failure } : {}),
    };
  }

  private blockedList(): Blocked[] {
    const out: Blocked[] = [];
    const add = (b: Blocked | null) => {
      if (b && !out.some((o) => o.command === b.command)) out.push(b);
    };
    for (const d of this.denials) add(d);
    add(this.tail);
    return out.map((b) => ({ ...b, tried: this.candidates.map((c) => c.command).filter((c) => c !== b.command) }));
  }

  map(line: string): WorkerEvent[] {
    let o: Json;
    try {
      o = obj(JSON.parse(line));
    } catch {
      return [];
    }
    const type = str(o.type);
    if (str(o.session_id)) this.session ??= str(o.session_id);
    if (type === "system") return this.system(o);
    if (type === "assistant") return this.assistant(o);
    if (type === "user") return this.user(o);
    if (type === "rate_limit_event") return this.rateLimit(o);
    if (type === "result" || ("duration_api_ms" in o && "usage" in o)) return this.result(o);
    return [];
  }

  private system(o: Json): WorkerEvent[] {
    const sub = str(o.subtype);
    if (sub === "init") this.session = str(o.session_id) || this.session;
    if (sub === "thinking_tokens") {
      const n = num(o.tokens) || num(o.thinking_tokens) || num(o.estimated_tokens);
      if (n > 0) this.pendingThinkingTokens = n;
    }
    return [];
  }

  private assistant(o: Json): WorkerEvent[] {
    const msg = obj(o.message);
    const content = Array.isArray(msg.content) ? msg.content : [];
    const out: WorkerEvent[] = [];
    for (const raw of content) {
      const b = obj(raw);
      const bt = str(b.type);
      if (bt === "text" && str(b.text)) {
        this.lastText = str(b.text);
        out.push({ type: "message", role: "assistant", text: str(b.text) });
      } else if (bt === "thinking" || bt === "redacted_thinking") {
        out.push(this.thinking(b, bt));
      } else if (bt === "tool_use") {
        const name = str(b.name);
        const input = obj(b.input);
        const target = str(input.file_path) || str(input.path) || str(input.command) || str(input.pattern) ||
          str(input.url) || str(input.query) || str(input.description) || str(input.prompt);
        const kind = toolKind(name);
        const call = str(b.id);
        if (call) this.calls.set(call, { kind, target });
        this.toolCalls += 1;
        out.push({ type: "tool_call", kind, target, vendor_tool: name, ...(call ? { call } : {}) });
      }
    }
    return out;
  }

  private thinking(b: Json, bt: string): WorkerEvent {
    const text = bt === "thinking" ? str(b.thinking) : "";
    this.thinkingEvents += 1;
    const replay = this.opts.putBlob ? this.opts.putBlob("thinking-replay", JSON.stringify(b)) : undefined;
    const tokens = this.pendingThinkingTokens;
    this.pendingThinkingTokens = undefined;
    return {
      type: "thinking",
      visibility: text ? "summary" : "hidden",
      ...(text ? { text } : {}),
      ...(tokens ? { tokens } : {}),
      ...(replay ? { replay } : {}),
    };
  }

  private user(o: Json): WorkerEvent[] {
    const msg = obj(o.message);
    const content = Array.isArray(msg.content) ? msg.content : [];
    const metas = new Map<string, Json>();
    if (Array.isArray(o.tool_result_meta)) for (const m of o.tool_result_meta) metas.set(str(obj(m).id), obj(m));
    const out: WorkerEvent[] = [];
    for (const raw of content) {
      const b = obj(raw);
      if (str(b.type) !== "tool_result") continue;
      const call = str(b.tool_use_id);
      const text = textOf(b.content);
      const isErr = b.is_error === true;
      const info = this.calls.get(call);
      const decision = str(obj(obj(metas.get(call)).permission_decision).decision);
      const blocked = info?.kind === "bash" && (decision === "deny" || (isErr && BLOCKED_TEXT.test(text)));
      if (blocked) {
        const b2: Blocked = { command: info.target, reason: firstLine(text, 300), call };
        this.candidates.push(b2);
        this.tail = b2;
      } else if (!isErr) {
        this.tail = null;
      }
      out.push({
        type: "tool_result",
        ok: !isErr,
        summary: firstLine(text) || (isErr ? "failed" : "ok"),
        ...packOutput(text, this.opts.putBlob),
        ...(call ? { call } : {}),
      });
    }
    return out;
  }

  private rateLimit(o: Json): WorkerEvent[] {
    const info = obj(o.rate_limit_info);
    const status = str(info.status);
    if (status) this.limitStatus = status;
    const windows: PlanLimit["windows"] = [];
    const uw = obj(info.unifiedWindows);
    const labels: [string, string][] = [["five_hour", "5h"], ["seven_day", "weekly"]];
    for (const [key, label] of labels) {
      const w = obj(uw[key]);
      if (typeof w.utilization === "number") {
        windows.push({ window: label, used: w.utilization, resets_at: new Date(num(w.resetsAt) * 1000).toISOString() });
      }
    }
    if (windows.length === 0 && typeof info.utilization === "number") {
      const label = str(info.rateLimitType) === "five_hour" ? "5h" : "weekly";
      windows.push({ window: label, used: info.utilization, resets_at: new Date(num(info.resetsAt) * 1000).toISOString() });
    }
    if (windows.length > 0) {
      this.plan = [{ provider: "claude-code", windows, read_at: (this.opts.now?.() ?? new Date()).toISOString() }];
    }
    if (status === "rejected" && !this.limitSeen) {
      this.limitSeen = true;
      this.failed = true;
      this.failure = "rate_limit";
      const reset = num(info.resetsAt);
      return [{
        type: "provider_error", provider: "claude-code", code: "rate_limit",
        ...(reset ? { resets_at: new Date(reset * 1000).toISOString() } : {}), branch_saved: true,
      }];
    }
    return [];
  }

  private result(o: Json): WorkerEvent[] {
    this.finished = true;
    const text = str(o.result);
    const out: WorkerEvent[] = [];
    const isErr = o.is_error === true || (str(o.subtype) !== "" && str(o.subtype) !== "success");
    // Claude Code reported an expired login as `result: success` with an error text, and no work done.
    const loginLie = !isErr && this.toolCalls === 0 && text.length < 400 && AUTH_TEXT.test(text);
    if (this.failed) {
      // already reported from a rate_limit_event
    } else if (loginLie || (isErr && AUTH_TEXT.test(text))) {
      out.push(this.providerError("auth"));
      out.push({ type: "error", code: "auth", message: firstLine(text, 300) });
    } else if (isErr && LIMIT_TEXT.test(text)) {
      out.push(this.providerError("rate_limit"));
      out.push({ type: "error", code: "rate_limit", message: firstLine(text, 300) });
    } else if (isErr) {
      out.push(this.providerError("error"));
      out.push({ type: "error", code: str(o.subtype) || "error", message: firstLine(text || "the run ended with an error", 300) });
    }
    if (this.failed) this.finished = false;
    if (!this.failed) this.summary = text;

    const usage = obj(o.usage);
    const details = obj(usage.output_tokens_details);
    if (this.thinkingEvents === 0 && num(details.thinking_tokens) > 0) {
      out.push({ type: "thinking", visibility: "hidden", tokens: num(details.thinking_tokens) });
    }
    if (Object.keys(usage).length > 0) {
      out.push({
        type: "usage",
        tokens_in: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens),
        tokens_out: num(usage.output_tokens),
        ...(this.limitStatus ? { limit_state: this.limitStatus } : {}),
      });
    }
    const denials = Array.isArray(o.permission_denials) ? o.permission_denials : [];
    for (const d of denials) {
      const dd = obj(d);
      const input = obj(dd.tool_input);
      const command = str(input.command) || str(input.file_path) || `${str(dd.tool_name)} ${JSON.stringify(input)}`.trim();
      this.denials.push({ command, reason: `${str(dd.tool_name)} was denied`, call: str(dd.tool_use_id) || undefined });
    }
    return out;
  }

  private providerError(code: string): WorkerEvent {
    this.failed = true;
    this.failure = code;
    return { type: "provider_error", provider: "claude-code", code, branch_saved: true };
  }

  end(): WorkerEvent[] {
    if (this.ended) return [];
    this.ended = true;
    if (this.failed) return [];
    return this.blockedList().map((b) => ({
      type: "approval_needed" as const,
      call: b.call ?? `blocked-${this.candidates.length}`,
      command: b.command,
      reason: b.reason,
      ...(b.tried && b.tried.length > 0 ? { tried: b.tried } : {}),
    }));
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : str(obj(c).text))).join("\n");
  return "";
}

// ---- Adapter ----

/** The repo's shared git dir for a linked worktree (`.git` file → `<repo>/.git/worktrees/<name>`), or null. */
export function commonGitDir(worktree: string): string | null {
  const f = join(worktree, ".git");
  if (!existsSync(f)) return null;
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(f, "utf8"));
    if (!m) return resolve(f);
    return resolve(dirname(resolve(worktree, (m[1] as string).trim())), "..");
  } catch {
    return resolve(f);
  }
}

/**
 * What a worker needs from the Mac to build and test, on top of its worktree (daemon/workers.md, "Dev tools").
 * Simulator and Xcode commands talk to CoreSimulator and other system services the sandbox cannot reach, and `gh`
 * reads its token from the Keychain: they run outside the sandbox, still through the permission flow. Builds write
 * DerivedData and package caches under ~/Library; package managers and git fetch from these hosts.
 */
export const DEV_SANDBOX = {
  // gh reads only: `gh auth token` (or `status --show-token`) would hand the worker the token, so no `gh auth`.
  excludedCommands: [
    "xcrun simctl *", "xcodebuild *",
    "gh pr view *", "gh pr list *", "gh pr checks *", "gh pr diff *", "gh issue view *", "gh issue list *",
    "gh run view *", "gh run list *", "gh repo view *",
    // The daemon starts the profile with the environment values; it needs no sandbox escape of its own (daemon/environment.md).
    "oasis run *",
  ],
  // Files that hold credentials. Reads of these fail inside the sandbox. `~` entries are relative to the home folder.
  denyRead: [
    "~/.zshrc", "~/.zprofile", "~/.bashrc", "~/.bash_profile", "~/.zsh_history", "~/.bash_history",
    "~/.ssh", "~/.aws", "~/.config/gh", "~/.gemini/**/mcp_config.json", "~/.codex/auth.json", "~/.oasis", "**/.env*",
  ],
  // `.env.example` holds names only. `.oasis/.env.local` is written by `oasis run` with config values (never secrets).
  allowRead: ["**/.env.example", "**/.oasis/.env.local"],
  writePaths: ["Library/Developer/Xcode/DerivedData", "Library/Caches/org.swift.swiftpm", "Library/org.swift.swiftpm", ".cache", ".npm"],
  allowedDomains: [
    "github.com", "*.github.com", "*.githubusercontent.com", "registry.npmjs.org", "*.npmjs.org", "registry.yarnpkg.com",
    "pypi.org", "files.pythonhosted.org", "crates.io", "*.crates.io", "proxy.golang.org", "sum.golang.org",
    "cdn.cocoapods.org", "swiftpackageindex.com", "developer.apple.com", "localhost", "127.0.0.1",
  ],
} as const;

/**
 * A single dev-tool command (`xcrun simctl …`, `xcodebuild …`, `gh …`) with nothing chained, piped or substituted:
 * what auto mode lets a vendor without `excludedCommands` (Codex) run outside its sandbox.
 */
export function isDevToolCommand(command: string): boolean {
  const c = command.trim();
  if (/[;&|`<>\n]|\$\(/.test(c)) return false;
  return DEV_SANDBOX.excludedCommands.some((p) => {
    const head = p.slice(0, -2);
    return c === head || c.startsWith(`${head} `);
  });
}

/** Claude Code's sandbox settings: writes limited to `allowWrite` plus the cwd, with the dev tools above. */
export function devSandbox(allowWrite: readonly string[], home = homedir()): { sandbox: object } {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      excludedCommands: [...DEV_SANDBOX.excludedCommands],
      filesystem: {
        allowWrite: [...allowWrite, ...DEV_SANDBOX.writePaths.map((p) => join(home, p))],
        denyRead: DEV_SANDBOX.denyRead.map((p) => (p.startsWith("~/") ? join(home, p.slice(2)) : p)),
        allowRead: [...DEV_SANDBOX.allowRead],
      },
      network: { allowedDomains: [...DEV_SANDBOX.allowedDomains], allowLocalBinding: true },
    },
  };
}

/** Claude Code's sandbox on, writes limited to the worktree plus the repo's git dir (commits need it). */
export function sandboxSettings(worktree: string): object {
  const gitDir = commonGitDir(worktree);
  return devSandbox(gitDir && gitDir !== join(worktree, ".git") ? [gitDir] : []);
}

export class ClaudeAdapter extends StreamAdapter {
  readonly provider = "claude-code" as const;
  protected defaultBin = "claude";

  capabilities(): WorkerCapabilities {
    return CLAUDE_PRINT_CAPS;
  }

  constructor(deps: AdapterDeps) {
    super(deps);
  }

  protected createMapper(): LineMapper {
    return new ClaudeMapper({ putBlob: this.deps.putBlob, now: () => (this.deps.clock ?? { now: () => new Date() }).now() });
  }

  protected buildArgs(i: LaunchInput): string[] {
    const dir = join(this.deps.rawDir, "settings");
    mkdirSync(dir, { recursive: true });
    const settings = join(dir, `task-${i.task}-sandbox.json`);
    writeFileSync(settings, JSON.stringify(sandboxSettings(i.spec.cwd)));
    const args = [
      "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto",
      "--setting-sources", "user,project,local", "--settings", settings,
    ];
    args.push(...modelArgs("claude-code", i.spec.model));
    if (i.spec.contextLimit) args.push("--autocompact", String(Math.min(1_000_000, Math.max(100_000, Math.round(i.spec.contextLimit)))));
    if (i.resume) args.push("--resume", i.resume);
    args.push(i.prompt);
    return args;
  }

  /** The `rate_limit_event` windows of the latest run. Empty until a run has reported them. */
  async readLimits(): Promise<PlanLimit[]> {
    return this.lastLimits;
  }
}
