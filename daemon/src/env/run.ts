// `oasis run <profile>`: the daemon starts an approved profile's command itself, outside the worker sandbox,
// with the allowlisted environment plus the profile's `needs`. Output goes back with every secret value
// replaced by [NAME]. The profile, its needs, the var kinds and setup come only from the union of the repo folders'
// manifests: what a worker can change (its worktree) never decides which values a command gets.
// Docs: daemon/environment.md, "Run profiles".

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Workspace } from "../contract/index.ts";
import { commonGitDir } from "../workers/claude.ts";
import { spawnRunner } from "../workers/process.ts";
import type { Proc, ProcessRunner } from "../workers/process.ts";
import type { ManifestProfile, Union, UnionProfile, UnionSetup } from "./manifest.ts";
import { makeRedactor, makeStreamRedactor } from "./redact.ts";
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
  /** The daemon's data folder: setup-done markers live here, out of every worktree. Unset (tests): in memory. */
  dataDir?: string;
}

const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+[^\s"'<>)]*/;
export const ENV_LOCAL = ".oasis/.env.local";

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

/** Output to the caller: lines go through a stream scrubber; `flush` sends what it still holds. */
interface Out {
  line(line: string): void;
  flush(): void;
}

const inside = (dir: string, parent: string): boolean => dir === parent || dir.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** True when `dir` is a checkout (the folder itself or a worktree) of the repo at `folder`. */
function sameRepo(dir: string, folder: string): boolean {
  if (inside(resolve(dir), resolve(folder))) return true;
  const a = commonGitDir(dir);
  return a !== null && a === commonGitDir(folder);
}

const dotenvLine = (name: string, value: string): string => `${name}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

export class ProfileRunner {
  private readonly services = new Map<string, Service>();
  private readonly run: ProcessRunner;
  private readonly setupDone = new Set<string>();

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

  /**
   * The profile (or setup) to run, from the union of the repo folders' manifests, and the folder it runs in.
   * A worker runs only its own repo's profiles, in its own worktree. A lead or the user runs in the repo's folder
   * (the user: in the folder they stand in, when it is a checkout of that repo).
   */
  private locate(scope: TaskScope, ws: Workspace, u: Union, args: RunArgs): { repo: string; cwd: string; profile?: UnionProfile; setup?: UnionSetup } {
    const repoPath = (id: string) => ws.repos.find((r) => r.id === id)?.path;
    if (args.repo && !repoPath(args.repo)) throw new Error(`unknown repo: ${args.repo}`);
    const home = scope.repo ?? ws.repos.find((r) => r.path === scope.worktree)?.id;
    if (scope.kind === "worker") {
      if (!home) throw new Error("this task has no repo");
      if (args.repo && args.repo !== home) throw new Error(`a task runs only its own repo's profiles (${home}), not ${args.repo}'s`);
    }
    const repos = scope.kind === "worker" ? [home as string] : args.repo ? [args.repo] : ws.repos.map((r) => r.id);
    let hit: { repo: string; profile?: UnionProfile; setup?: UnionSetup } | undefined;
    for (const repo of repos) {
      if (args.setup) {
        const setup = u.setup.find((x) => x.repo === repo);
        if (setup) hit = { repo, setup };
      } else {
        const profile = u.profiles.find((p) => p.repo === repo && p.name === args.profile);
        if (profile) hit = { repo, profile };
      }
      if (hit) break;
    }
    if (!hit) {
      const bad = u.problems.find((p) => repos.includes(p.repo));
      if (bad) throw new Error(`.oasis/env.yml in ${bad.repo}: ${bad.message}`);
      throw new Error(args.setup ? "no setup script in the manifest" : `no profile named ${args.profile ?? "(none given)"} in .oasis/env.yml`);
    }
    const folder = repoPath(hit.repo) as string;
    let cwd = folder;
    if (scope.kind === "worker") cwd = scope.worktree;
    else if (scope.kind === "user" && scope.worktree !== folder && sameRepo(scope.worktree, folder)) cwd = scope.worktree;
    return { ...hit, cwd };
  }

  private setupKey(cwd: string, hash: string): { key: string; file?: string } {
    const key = createHash("sha256").update(`${resolve(cwd)}\0${hash}`).digest("hex").slice(0, 40);
    return { key, ...(this.deps.dataDir ? { file: join(this.deps.dataDir, "env-setup", key) } : {}) };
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

    const u = env.union(scope.workspace);
    const { repo, cwd, profile, setup } = this.locate(scope, ws, u, args);
    const name = setup ? "setup" : (args.profile as string);
    const hash = setup ? setup.hash : (profile as UnionProfile).hash;
    if (!env.isApproved(scope.workspace, repo, setup ? "setup" : "profile", setup ? "" : name, hash)) {
      throw new Error(`${setup ? "the setup script" : `profile ${name}`} is not approved. Ask the user to review and approve it (app: Environment, or \`oasis env approve\`).`);
    }

    // Values: the profile's needs (setup: the names its repo declares), config defaults. Kinds and tiers per the union.
    const decl = new Map(u.vars.map((v) => [v.name, v]));
    const wanted = setup ? setup.names : (profile as UnionProfile).needs;
    if (scope.kind !== "user") {
      const prod = wanted.filter((n) => decl.get(n)?.tier === "production");
      if (prod.length) throw new Error(`${setup ? "setup" : `profile ${name}`} needs a production value (${prod.join(", ")}). Only the user runs it, from their own terminal: \`oasis run ${setup ? "--setup" : name}\`.`);
    }
    const values = new Map<string, string>();
    const missing: string[] = [];
    for (const n of wanted) {
      const got = env.get(scope.workspace, n) ?? decl.get(n)?.default;
      if (got === undefined) {
        if (!setup) missing.push(n);
      } else values.set(n, got);
    }
    if (missing.length) throw new Error(`missing values: ${missing.join(", ")}. Ask the lead to request them (oasis.env_request); the user sets them in the app or with \`oasis env set\`.`);
    // `.env.local`: only the repo's names that the union marks config. A secret never touches the worktree.
    const declared = new Set(u.declared.find((d) => d.repo === repo)?.names ?? []);
    const localLines = u.vars.filter((v) => v.kind === "config" && declared.has(v.name)).flatMap((v) => {
      const got = env.get(scope.workspace, v.name) ?? v.default;
      return got === undefined ? [] : [dotenvLine(v.name, got)];
    });
    if (localLines.length) {
      const file = join(cwd, ENV_LOCAL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${localLines.join("\n")}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      excludeLocal(cwd, [ENV_LOCAL]);
    }

    const secrets = env.workspaceSecrets(scope.workspace);
    const scrub = makeRedactor(secrets);
    const stream = makeStreamRedactor(secrets);
    const cap = this.deps.maxOutputChars ?? 2_000_000;
    let sent = 0;
    const send = (text: string) => {
      if (text === "" || sent > cap) return;
      sent += text.length;
      emit(sent > cap ? "[output truncated]\n" : text);
    };
    const out: Out = { line: (line) => send(stream.push(`${line}\n`)), flush: () => send(stream.end()) };
    const spawn = (command: string): Proc =>
      this.run({ cmd: "/bin/sh", args: ["-c", `exec 2>&1; ${command}`], cwd, env: Object.fromEntries(values), stdin: "ignore" });

    if (setup) {
      // The marker lives in the daemon's data folder, keyed by worktree and hash: a worker cannot forge or clear it.
      const mark = this.setupKey(cwd, hash);
      const done = mark.file ? existsSync(mark.file) : this.setupDone.has(mark.key);
      if (done) return { ok: true, message: "setup already done for this worktree" };
      for (const command of setup.commands) {
        out.line(`$ ${command}`);
        const r = await this.pump(spawn(command), out, signal);
        if (r.code !== 0) {
          out.flush();
          env.recordRun(scope.workspace, repo, "setup", false);
          return { ok: false, exit: r.code, message: "setup failed" };
        }
      }
      out.flush();
      if (mark.file) {
        mkdirSync(dirname(mark.file), { recursive: true });
        writeFileSync(mark.file, `${resolve(cwd)}\n`, { mode: 0o600 });
      } else this.setupDone.add(mark.key);
      env.recordRun(scope.workspace, repo, "setup", true);
      return { ok: true, exit: 0 };
    }

    const p = profile as UnionProfile;
    if (!p.service) {
      const r = await this.pump(spawn(p.run), out, signal);
      out.flush();
      const ok = r.code === 0;
      env.recordRun(scope.workspace, repo, name, ok);
      return { ok, exit: r.code, ...(ok ? {} : { message: signal?.aborted ? "stopped" : `exited with ${r.code}` }) };
    }
    return this.startService(scope, repo, name, p, spawn(p.run), out, scrub);
  }

  /** Stream a process's lines through `out` until it exits. An abort kills it. */
  private async pump(proc: Proc, out: Out, signal?: AbortSignal): Promise<{ code: number | null }> {
    const onAbort = () => proc.kill();
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for await (const line of proc.lines) out.line(line);
      return { code: (await proc.exited).code };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async startService(
    scope: TaskScope, repo: string, name: string, profile: ManifestProfile,
    proc: Proc, out: Out, scrub: (t: string) => string,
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
      if (!announced) out.flush();
      announced = true;
      resolveReady(r);
    };
    void (async () => {
      for await (const line of proc.lines) {
        svc.tail.push(line);
        if (svc.tail.length > 200) svc.tail.shift();
        if (!announced) out.line(line);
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
