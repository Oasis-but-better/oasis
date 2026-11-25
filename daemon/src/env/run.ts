// `oasis run <profile>`: the daemon starts an approved profile's command itself, outside the worker sandbox,
// with the allowlisted environment plus the profile's `needs`. Output goes back with every vault value
// replaced by [NAME]. Docs: daemon/environment.md, "Run profiles".

import { chmodSync, existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Workspace } from "../contract/index.ts";
import { commonGitDir } from "../workers/claude.ts";
import { spawnRunner } from "../workers/process.ts";
import type { Proc, ProcessRunner } from "../workers/process.ts";
import { MANIFEST_PATH, profileHash, setupHash } from "./manifest.ts";
import type { Manifest } from "./manifest.ts";
import { makeRedactor } from "./redact.ts";
import type { EnvService } from "./service.ts";
import { leadKey, taskKey } from "./tokens.ts";
import type { TaskScope, TaskTokens } from "./tokens.ts";

export interface RunArgs {
  profile?: string;
  repo?: string;
  stop?: boolean;
  setup?: boolean;
}

export interface RunResult {
  ok: boolean;
  exit?: number | null;
  /** Service profiles: the ready line matched. */
  ready?: boolean;
  /** Service profiles: the first localhost URL the process printed. */
  url?: string;
  message?: string;
}

export interface RunnerDeps {
  env: EnvService;
  tokens: TaskTokens;
  /** Injectable for tests. */
  runner?: ProcessRunner;
  /** A service that never prints its ready line returns after this long. Default 60 s. */
  readyTimeoutMs?: number;
  /** Output sent back to the caller, at most. Default 2 MB. */
  maxOutputChars?: number;
}

const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+[^\s"'<>)]*/;
export const ENV_LOCAL = ".oasis/.env.local";
const SETUP_MARK = ".oasis/.setup-done";

interface Service {
  proc: Proc;
  ownerKey: string;
  tail: string[];
  exited: boolean;
}

export const ownerKeyOf = (scope: TaskScope): string =>
  scope.kind === "worker" && scope.task !== undefined ? taskKey(scope.task) : scope.kind === "user" ? `user:${scope.workspace}` : leadKey(scope.workspace);

/** Append patterns to the repo's `info/exclude` (shared by its worktrees). Safe to call again. */
export function excludeLocal(dir: string, patterns: string[]): void {
  const gitDir = commonGitDir(dir);
  if (!gitDir) return;
  const info = join(gitDir, "info");
  const file = join(info, "exclude");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const have = new Set(text.split("\n").map((l) => l.trim()));
  const add = patterns.filter((p) => !have.has(p));
  if (add.length === 0) return;
  mkdirSync(info, { recursive: true });
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${add.map((p) => `${p}\n`).join("")}`);
}

const dotenvLine = (name: string, value: string): string => `${name}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

export class ProfileRunner {
  private readonly services = new Map<string, Service>();
  private readonly run: ProcessRunner;

  constructor(private readonly deps: RunnerDeps) {
    this.run = deps.runner ?? spawnRunner;
    // A service lives as long as the task (or lead session) that started it.
    deps.tokens.onRevoke((_scope, key) => this.stopOwner(key));
  }

  stopOwner(key: string): void {
    for (const [k, s] of this.services) {
      if (s.ownerKey !== key) continue;
      s.proc.kill();
      this.services.delete(k);
    }
  }

  stopAll(): void {
    for (const s of this.services.values()) s.proc.kill();
    this.services.clear();
  }

  /** Services running now, as `workspace|worktree|profile`. */
  running(): string[] {
    return [...this.services.keys()];
  }

  /** The folder a profile's manifest comes from, and the repo it belongs to. */
  private locate(scope: TaskScope, ws: Workspace, args: RunArgs): { manifest: Manifest; repo: string; cwd: string } {
    const repoPath = (id: string) => ws.repos.find((r) => r.id === id)?.path;
    if (args.repo && !repoPath(args.repo)) throw new Error(`unknown repo: ${args.repo}`);
    const dirs: { dir: string; repo: string }[] = [];
    const home = scope.repo ?? ws.repos.find((r) => r.path === scope.worktree)?.id ?? ws.repos[0]?.id ?? "";
    if (args.repo) {
      // A worker's worktree is its own repo's checkout; another repo's profile runs from that repo's folder.
      if (scope.kind === "worker" && args.repo === home) dirs.push({ dir: scope.worktree, repo: home });
      dirs.push({ dir: repoPath(args.repo) as string, repo: args.repo });
    } else {
      dirs.push({ dir: scope.worktree, repo: home });
      for (const r of ws.repos) dirs.push({ dir: r.path, repo: r.id });
    }
    for (const d of dirs) {
      const m = this.deps.env.manifestIn(d.dir);
      if (!m) continue;
      if ("problem" in m) throw new Error(`${MANIFEST_PATH} in ${d.repo}: ${m.problem}`);
      const has = args.setup ? m.setup.length > 0 : args.profile !== undefined && args.profile in m.profiles;
      if (!has) continue;
      // A worker's profile runs in its own worktree, even when the manifest came from the repo folder. Leads and users run where the manifest is.
      return { manifest: m, repo: d.repo, cwd: scope.kind === "worker" ? scope.worktree : d.dir };
    }
    throw new Error(args.setup ? "no setup script in the manifest" : `no profile named ${args.profile ?? "(none given)"} in .oasis/env.yml`);
  }

  async execute(scope: TaskScope, args: RunArgs, emit: (chunk: string) => void, signal?: AbortSignal): Promise<RunResult> {
    const { env } = this.deps;
    const ws = env.workspace(scope.workspace);
    if (!ws) throw new Error(`unknown workspace: ${scope.workspace}`);
    if (!args.setup && !args.profile) throw new Error("name a profile: oasis run <profile>");

    if (args.stop) {
      const key = `${scope.workspace}|${scope.worktree}|${args.profile ?? ""}`;
      const s = this.services.get(key);
      if (!s) return { ok: true, message: "not running" };
      s.proc.kill();
      this.services.delete(key);
      return { ok: true, message: "stopped" };
    }

    const { manifest, repo, cwd } = this.locate(scope, ws, args);
    const name = args.setup ? "setup" : (args.profile as string);
    const hash = args.setup ? setupHash(manifest.setup) : profileHash(manifest.profiles[name] as NonNullable<Manifest["profiles"][string]>);
    if (!env.isApproved(scope.workspace, repo, args.setup ? "setup" : "profile", args.setup ? "" : name, hash)) {
      throw new Error(`${args.setup ? "the setup script" : `profile ${name}`} is not approved. Ask the user to review and approve it (app: Environment, or \`oasis env approve\`).`);
    }

    // Values: the profile's needs (setup gets every declared name that is set), config defaults, `.env.local` for config.
    const values = new Map<string, string>();
    const missing: string[] = [];
    const wanted = args.setup ? manifest.vars.map((v) => v.name) : (manifest.profiles[name] as NonNullable<Manifest["profiles"][string]>).needs;
    for (const n of wanted) {
      const v = manifest.vars.find((x) => x.name === n);
      const got = env.get(scope.workspace, n) ?? v?.default;
      if (got === undefined) {
        if (!args.setup) missing.push(n);
      } else values.set(n, got);
    }
    if (missing.length) throw new Error(`missing values: ${missing.join(", ")}. Ask the lead to request them (oasis.env_request); the user sets them in the app or with \`oasis env set\`.`);
    const config = manifest.vars.filter((v) => v.kind === "config");
    const localLines = config.flatMap((v) => {
      const got = env.get(scope.workspace, v.name) ?? v.default;
      return got === undefined ? [] : [dotenvLine(v.name, got)];
    });
    if (localLines.length) {
      const file = join(cwd, ENV_LOCAL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${localLines.join("\n")}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      excludeLocal(cwd, [ENV_LOCAL, SETUP_MARK]);
    }

    const scrub = makeRedactor(env.entries(scope.workspace));
    const cap = this.deps.maxOutputChars ?? 2_000_000;
    let sent = 0;
    const out = (line: string) => {
      if (sent > cap) return;
      const text = scrub(line) + "\n";
      sent += text.length;
      emit(sent > cap ? "[output truncated]\n" : text);
    };
    const spawn = (command: string): Proc =>
      this.run({ cmd: "/bin/sh", args: ["-c", `exec 2>&1; ${command}`], cwd, env: Object.fromEntries(values), stdin: "ignore" });

    if (args.setup) {
      const mark = join(cwd, SETUP_MARK);
      if (existsSync(mark) && readFileSync(mark, "utf8").trim() === hash) return { ok: true, message: "setup already done for this worktree" };
      for (const command of manifest.setup) {
        out(`$ ${command}`);
        const r = await this.pump(spawn(command), out, signal);
        if (r.code !== 0) {
          env.recordRun(scope.workspace, repo, "setup", false);
          return { ok: false, exit: r.code, message: "setup failed" };
        }
      }
      mkdirSync(dirname(mark), { recursive: true });
      writeFileSync(mark, `${hash}\n`);
      env.recordRun(scope.workspace, repo, "setup", true);
      return { ok: true, exit: 0 };
    }

    const profile = manifest.profiles[name] as NonNullable<Manifest["profiles"][string]>;
    if (!profile.service) {
      const r = await this.pump(spawn(profile.run), out, signal);
      const ok = r.code === 0;
      env.recordRun(scope.workspace, repo, name, ok);
      return { ok, exit: r.code, ...(ok ? {} : { message: signal?.aborted ? "stopped" : `exited with ${r.code}` }) };
    }
    return this.startService(scope, repo, name, profile, spawn(profile.run), out, scrub);
  }

  /** Stream a process's lines through `out` until it exits. An abort kills it. */
  private async pump(proc: Proc, out: (line: string) => void, signal?: AbortSignal): Promise<{ code: number | null }> {
    const onAbort = () => proc.kill();
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for await (const line of proc.lines) out(line);
      return { code: (await proc.exited).code };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async startService(
    scope: TaskScope, repo: string, name: string, profile: NonNullable<Manifest["profiles"][string]>,
    proc: Proc, out: (line: string) => void, scrub: (t: string) => string,
  ): Promise<RunResult> {
    const key = `${scope.workspace}|${scope.worktree}|${name}`;
    const existing = this.services.get(key);
    if (existing && !existing.exited) {
      proc.kill();
      return { ok: true, ready: true, message: "already running", ...this.urlOf(existing, scrub) };
    }
    const svc: Service = { proc, ownerKey: ownerKeyOf(scope), tail: [], exited: false };
    this.services.set(key, svc);
    let url: string | undefined;
    let ready = false;
    let resolveReady: (r: RunResult) => void = () => undefined;
    const first = new Promise<RunResult>((resolve) => (resolveReady = resolve));
    let announced = false;
    const done = (r: RunResult) => {
      announced = true;
      resolveReady(r);
    };
    void (async () => {
      for await (const line of proc.lines) {
        svc.tail.push(line);
        if (svc.tail.length > 200) svc.tail.shift();
        if (!announced) out(line);
        url ??= LOCAL_URL.exec(line)?.[0];
        if (!ready && (profile.ready ? line.includes(profile.ready) : url !== undefined)) {
          ready = true;
          done({ ok: true, ready: true, ...(url ? { url: scrub(url) } : {}) });
        }
      }
    })();
    void proc.exited.then((x) => {
      svc.exited = true;
      if (this.services.get(key) === svc) this.services.delete(key);
      this.deps.env.recordRun(scope.workspace, repo, name, x.code === 0 || ready);
      if (!announced) done({ ok: false, exit: x.code, message: `exited with ${x.code} before it was ready` });
    });
    const timer = setTimeout(() => {
      if (!announced) done({ ok: true, ready: false, ...(url ? { url: scrub(url) } : {}), message: "still starting; no ready line yet" });
    }, this.deps.readyTimeoutMs ?? 60_000);
    timer.unref();
    const result = await first;
    clearTimeout(timer);
    return result;
  }

  private urlOf(s: Service, scrub: (t: string) => string): { url?: string } {
    for (const l of s.tail) {
      const m = LOCAL_URL.exec(l)?.[0];
      if (m) return { url: scrub(m) };
    }
    return {};
  }
}
