// A workspace's environment: manifests, vault values, approvals, state for the app. Values never leave the vault here.

import type { EnvProfileState, EnvSetupState, EnvState, EnvVarState, Workspace } from "../contract/index.ts";
import type { Bus, Clock } from "../core/interfaces.ts";
import type { Vault } from "../daemon/vault.ts";
import type { Store } from "../store/index.ts";
import { looksLikeSecret } from "./guard.ts";
import { statSync } from "node:fs";
import { join } from "node:path";
import { loadRepoManifest, MANIFEST_PATH, unionManifests } from "./manifest.ts";
import type { Union } from "./manifest.ts";
import { MIN_SECRET_LEN } from "./redact.ts";
import type { EnvEntry } from "./redact.ts";

export interface EnvServiceDeps {
  store: Store;
  vault: Vault;
  bus: Bus;
  clock: Clock;
}

export class EnvService {
  private readonly lastRuns = new Map<string, { ok: boolean; at: string }>();
  /** Parsed manifests by file, while the file's mtime and size stay the same (the store's redaction reads the union often). */
  private readonly manifests = new Map<string, { stamp: string; loaded: ReturnType<typeof loadRepoManifest> }>();

  constructor(private readonly deps: EnvServiceDeps) {}

  workspaces(): Workspace[] {
    return this.deps.store.list<Workspace>("workspaces");
  }

  workspace(id: string): Workspace | undefined {
    return this.deps.store.get<Workspace>("workspaces", id);
  }

  private load(dir: string): ReturnType<typeof loadRepoManifest> {
    const file = join(dir, MANIFEST_PATH);
    let stamp = "none";
    try {
      const st = statSync(file);
      stamp = `${st.mtimeMs}|${st.size}|${st.ino}`;
    } catch {
      // no manifest
    }
    const have = this.manifests.get(file);
    if (have && have.stamp === stamp) return have.loaded;
    const loaded = stamp === "none" ? null : loadRepoManifest(dir);
    this.manifests.set(file, { stamp, loaded });
    return loaded;
  }

  /**
   * The source of truth: manifests read from each repo's main checkout (its folder in the workspace), never from a
   * task worktree. Which names exist, which are config, and what a profile or setup gets all come from here.
   */
  union(workspace: string): Union {
    const ws = this.workspace(workspace);
    const items = (ws?.repos ?? []).map((r) => {
      const loaded = this.load(r.path);
      return loaded === null ? { repo: r.id } : "manifest" in loaded ? { repo: r.id, manifest: loaded.manifest } : { repo: r.id, problem: loaded.problem };
    });
    return unionManifests(items);
  }

  // ---- approvals ----

  isApproved(workspace: string, repo: string, kind: "profile" | "setup", name: string, hash: string): boolean {
    const row = this.deps.store.db
      .prepare("SELECT 1 AS x FROM env_approvals WHERE workspace = ? AND repo = ? AND kind = ? AND name = ? AND hash = ?")
      .get(workspace, repo, kind, name, hash);
    return row !== undefined;
  }

  /** Records the approval. Only the hash of the command text the user saw counts: any change needs a new approval. */
  approve(workspace: string, repo: string, kind: "profile" | "setup", name: string, hash: string): void {
    const u = this.union(workspace);
    const current = kind === "setup" ? u.setup.find((s) => s.repo === repo)?.hash : u.profiles.find((p) => p.repo === repo && p.name === name)?.hash;
    if (current === undefined) throw new Error(`no ${kind}${name ? ` ${name}` : ""} in ${repo}'s manifest`);
    if (current !== hash) throw new Error("the command changed since you looked: review it again");
    this.deps.store.db
      .prepare("INSERT OR IGNORE INTO env_approvals (workspace, repo, kind, name, hash, approved_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(workspace, repo, kind, name, hash, this.deps.clock.now().toISOString());
  }

  recordRun(workspace: string, repo: string, name: string, ok: boolean): void {
    this.lastRuns.set(`${workspace}|${repo}|${name}`, { ok, at: this.deps.clock.now().toISOString() });
    this.push(workspace);
  }

  // ---- state ----

  state(workspace: string): EnvState {
    const u = this.union(workspace);
    const set = new Map(this.deps.vault.list(workspace).map((v) => [v.name, v]));
    const vars: EnvVarState[] = u.vars.map((v) => {
      const have = set.get(v.name);
      return {
        name: v.name, kind: v.kind, purpose: v.purpose, repo: v.repo, required: v.required, tier: v.tier,
        status: have ? "set" : v.default !== undefined ? "default" : "missing",
        ...(have ? { set_at: have.set_at } : {}),
      };
    });
    const profiles: EnvProfileState[] = u.profiles.map((p) => {
      const last = this.lastRuns.get(`${workspace}|${p.repo}|${p.name}`);
      return {
        repo: p.repo, name: p.name, run: p.run, needs: p.needs, service: p.service, hash: p.hash,
        approved: this.isApproved(workspace, p.repo, "profile", p.name, p.hash),
        ...(last ? { last } : {}),
      };
    });
    const setup: EnvSetupState[] = u.setup.map((s) => ({
      repo: s.repo, commands: s.commands, hash: s.hash, approved: this.isApproved(workspace, s.repo, "setup", "", s.hash),
    }));
    return { vars, profiles, setup, ...(u.problems.length ? { problems: u.problems } : {}) };
  }

  /** Send the workspace's environment to the app. */
  push(workspace: string): void {
    this.deps.bus.emit("state", { entity: "env", id: workspace, value: this.state(workspace) });
  }

  /** For the snapshot: state by workspace id. */
  allStates(): Record<string, EnvState> {
    return Object.fromEntries(this.deps.store.list<Workspace>("workspaces").filter((w) => !w.archived).map((w) => [w.id, this.state(w.id)]));
  }

  /** What blocks the environment: required values still missing, commands not approved. */
  check(workspace: string): { ok: boolean; missing: string[]; unapproved: string[]; problems: string[] } {
    const s = this.state(workspace);
    const missing = s.vars.filter((v) => v.required && v.status === "missing").map((v) => v.name);
    const unapproved = [
      ...s.profiles.filter((p) => !p.approved).map((p) => `${p.repo}:${p.name}`),
      ...s.setup.filter((x) => !x.approved).map((x) => `${x.repo}:setup`),
    ];
    const problems = (s.problems ?? []).map((p) => `${p.repo}: ${p.message}`);
    return { ok: missing.length === 0 && unapproved.length === 0 && problems.length === 0, missing, unapproved, problems };
  }

  // ---- values ----

  get(workspace: string, name: string): string | undefined {
    return this.deps.vault.get(workspace, name);
  }

  /** Config only when the union declares it config; an unknown name is a secret. */
  isSecret(workspace: string, name: string): boolean {
    return this.union(workspace).vars.find((v) => v.name === name)?.kind !== "config";
  }

  set(workspace: string, name: string, value: string, by: "app" | "mac"): void {
    if (this.isSecret(workspace, name) && value.length < MIN_SECRET_LEN) {
      throw new Error(`${name} is a secret: it must be at least ${MIN_SECRET_LEN} characters. A shorter value cannot be kept out of logs.`);
    }
    const tier = this.union(workspace).vars.find((v) => v.name === name)?.tier;
    this.deps.vault.set(workspace, name, value, { by, ...(tier ? { tier } : {}) });
  }

  remove(workspace: string, name: string): void {
    this.deps.vault.remove(workspace, name);
  }

  tierOf(workspace: string, name: string): string | undefined {
    return this.union(workspace).vars.find((v) => v.name === name)?.tier;
  }

  /** Every stored value of the workspace. */
  entries(workspace: string): EnvEntry[] {
    return this.deps.vault
      .list(workspace)
      .map((v) => ({ name: v.name, value: this.deps.vault.get(workspace, v.name) ?? "" }))
      .filter((e) => e.value !== "");
  }

  /** The workspace's secret values (per the union; an unknown name is a secret), for redaction of its runs. */
  workspaceSecrets(workspace: string): EnvEntry[] {
    const config = new Set(this.union(workspace).vars.filter((v) => v.kind === "config").map((v) => v.name));
    return this.entries(workspace).filter((e) => !config.has(e.name));
  }

  /**
   * Every secret value in the vault, for the paste guard and the logs. Scopes that are no workspace (Oasis's own keys,
   * a removed workspace) are all secret. Config values are not secret: a URL in chat is fine.
   */
  secretEntries(): EnvEntry[] {
    const ids = new Set(this.deps.store.list<Workspace>("workspaces").map((w) => w.id));
    const out: EnvEntry[] = [];
    for (const scope of this.deps.vault.scopes()) {
      if (ids.has(scope)) out.push(...this.workspaceSecrets(scope));
      else out.push(...this.entries(scope));
    }
    return out;
  }

  /** Paste guard for text the user sends toward the lead or a worker. */
  guard(text: string): { name_hint: string } | null {
    return looksLikeSecret(text, this.secretEntries());
  }
}
