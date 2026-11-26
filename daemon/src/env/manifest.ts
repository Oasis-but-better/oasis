// `.oasis/env.yml`: parse, validate, union per workspace, hash for approval. Names only, never values.
// Docs: daemon/environment.md, "Manifest".

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { looksLikeSecret } from "./guard.ts";

export const NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
export const MANIFEST_PATH = ".oasis/env.yml";

export type VarKind = "secret" | "config";
export type VarTier = "test" | "dev" | "production";

export interface ManifestVar {
  name: string;
  kind: VarKind;
  purpose: string;
  required: boolean;
  where?: string;
  tier: VarTier;
  /** Config only. */
  default?: string;
}

export interface ManifestProfile {
  run: string;
  needs: string[];
  service: boolean;
  ready?: string;
}

export interface Manifest {
  version: 1;
  vars: ManifestVar[];
  setup: string[];
  profiles: Record<string, ManifestProfile>;
}

export type ParseResult = { ok: true; manifest: Manifest } | { ok: false; error: string };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const bad = (error: string): ParseResult => ({ ok: false, error });

export function parseManifest(text: string): ParseResult {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (e) {
    return bad(`not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }
  if (!isObj(doc)) return bad("the manifest must be a YAML mapping");
  if (doc.version !== 1) return bad("version must be 1");
  // A pasted value in a manifest would be committed. Refuse it.
  if (looksLikeSecret(text)) return bad("the manifest looks like it holds a secret value; it may hold names only");

  const vars: ManifestVar[] = [];
  const seen = new Set<string>();
  if (doc.vars !== undefined && !Array.isArray(doc.vars)) return bad("vars must be a list");
  for (const [i, raw] of ((doc.vars ?? []) as unknown[]).entries()) {
    if (!isObj(raw)) return bad(`vars[${i}] must be a mapping`);
    const name = raw.name;
    if (typeof name !== "string" || !NAME_RE.test(name)) return bad(`vars[${i}].name must match [A-Z_][A-Z0-9_]*`);
    if (seen.has(name)) return bad(`duplicate var: ${name}`);
    seen.add(name);
    const kind = raw.kind ?? "secret";
    if (kind !== "secret" && kind !== "config") return bad(`${name}: kind must be secret or config`);
    const tier = raw.tier ?? "dev";
    if (tier !== "test" && tier !== "dev" && tier !== "production") return bad(`${name}: tier must be test, dev or production`);
    if (raw.purpose !== undefined && typeof raw.purpose !== "string") return bad(`${name}: purpose must be text`);
    if (raw.where !== undefined && typeof raw.where !== "string") return bad(`${name}: where must be text`);
    if (raw.required !== undefined && typeof raw.required !== "boolean") return bad(`${name}: required must be true or false`);
    let def: string | undefined;
    if (raw.default !== undefined) {
      if (kind === "secret") return bad(`${name}: a secret cannot have a default`);
      if (typeof raw.default !== "string" && typeof raw.default !== "number" && typeof raw.default !== "boolean") return bad(`${name}: default must be a scalar`);
      def = String(raw.default);
    }
    vars.push({
      name, kind, tier,
      purpose: (raw.purpose as string | undefined) ?? "",
      required: (raw.required as boolean | undefined) ?? false,
      ...(raw.where ? { where: raw.where as string } : {}),
      ...(def !== undefined ? { default: def } : {}),
    });
  }

  const setup: string[] = [];
  if (doc.setup !== undefined && !Array.isArray(doc.setup)) return bad("setup must be a list of commands");
  for (const [i, c] of ((doc.setup ?? []) as unknown[]).entries()) {
    if (typeof c !== "string" || c.trim() === "") return bad(`setup[${i}] must be a command`);
    setup.push(c);
  }

  const profiles: Record<string, ManifestProfile> = {};
  if (doc.profiles !== undefined && !isObj(doc.profiles)) return bad("profiles must be a mapping");
  for (const [name, raw] of Object.entries((doc.profiles ?? {}) as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return bad(`profile name is not valid: ${name}`);
    if (!isObj(raw)) return bad(`profile ${name} must be a mapping`);
    if (typeof raw.run !== "string" || raw.run.trim() === "") return bad(`profile ${name}: run must be a command`);
    const needs = raw.needs ?? [];
    if (!Array.isArray(needs) || !needs.every((n) => typeof n === "string")) return bad(`profile ${name}: needs must be a list of names`);
    for (const n of needs as string[]) if (!seen.has(n)) return bad(`profile ${name}: needs ${n}, which vars does not declare`);
    if (raw.service !== undefined && typeof raw.service !== "boolean") return bad(`profile ${name}: service must be true or false`);
    if (raw.ready !== undefined && typeof raw.ready !== "string") return bad(`profile ${name}: ready must be text`);
    if (raw.ready !== undefined && raw.service !== true) return bad(`profile ${name}: ready needs service: true`);
    profiles[name] = {
      run: raw.run, needs: needs as string[], service: raw.service === true,
      ...(raw.ready ? { ready: raw.ready } : {}),
    };
  }
  return { ok: true, manifest: { version: 1, vars, setup, profiles } };
}

/** The repo's manifest on disk. `null` when the repo has none. */
export function loadRepoManifest(dir: string): { manifest: Manifest } | { problem: string } | null {
  const file = join(dir, MANIFEST_PATH);
  if (!existsSync(file)) return null;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return { problem: e instanceof Error ? e.message : String(e) };
  }
  const r = parseManifest(text);
  return r.ok ? { manifest: r.manifest } : { problem: r.error };
}

// ---- Hashes: approval is bound to the command text ----

const sha = (x: unknown): string => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 32);

/** What a command gets for a name: the declaration the union enforces. A flipped kind or tier needs a new approval. */
export interface VarDecl {
  name: string;
  kind: VarKind;
  tier: VarTier;
}

const declsOf = (decls: readonly VarDecl[]): VarDecl[] =>
  [...decls].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((d) => ({ name: d.name, kind: d.kind, tier: d.tier }));

/** Covers everything that changes what runs: the command, which values it gets (name, kind, tier), and its service behavior. */
export function profileHash(p: ManifestProfile, decls: readonly VarDecl[] = []): string {
  return sha({ run: p.run, needs: [...p.needs].sort(), vars: declsOf(decls), service: p.service, ready: p.ready ?? null });
}

/** Covers the commands and the declarations of every value setup gets. */
export function setupHash(commands: readonly string[], decls: readonly VarDecl[] = []): string {
  return sha({ setup: commands, vars: declsOf(decls) });
}

// ---- Union per workspace ----

export interface UnionVar extends ManifestVar {
  /** The first repo that declares it. */
  repo: string;
}

export interface UnionProfile extends ManifestProfile {
  repo: string;
  name: string;
  hash: string;
}

export interface UnionSetup {
  repo: string;
  commands: string[];
  /** The names setup gets: those the repo declares. */
  names: string[];
  hash: string;
}

export interface Union {
  vars: UnionVar[];
  profiles: UnionProfile[];
  setup: UnionSetup[];
  /** The names each repo declares (its kind and tier come from `vars`, the first declaration). */
  declared: { repo: string; names: string[] }[];
  problems: { repo: string; message: string }[];
}

/**
 * A workspace's environment: every repo's vars (a name in two repos is one var; the first declaration wins), profiles
 * and setup. Read from the repo folders only: a task worktree never decides which names exist or what they are.
 */
export function unionManifests(items: { repo: string; manifest?: Manifest; problem?: string }[]): Union {
  const out: Union = { vars: [], profiles: [], setup: [], declared: [], problems: [] };
  const byName = new Map<string, UnionVar>();
  for (const it of items) {
    if (it.problem) out.problems.push({ repo: it.repo, message: it.problem });
    const m = it.manifest;
    if (!m) continue;
    for (const v of m.vars) {
      if (byName.has(v.name)) continue;
      const u = { ...v, repo: it.repo };
      byName.set(v.name, u);
      out.vars.push(u);
    }
  }
  const decl = (names: readonly string[]): VarDecl[] => names.flatMap((n) => {
    const v = byName.get(n);
    return v ? [{ name: n, kind: v.kind, tier: v.tier }] : [];
  });
  for (const it of items) {
    const m = it.manifest;
    if (!m) continue;
    const names = m.vars.map((v) => v.name);
    out.declared.push({ repo: it.repo, names });
    for (const [name, p] of Object.entries(m.profiles)) out.profiles.push({ ...p, repo: it.repo, name, hash: profileHash(p, decl(p.needs)) });
    if (m.setup.length > 0) out.setup.push({ repo: it.repo, commands: m.setup, names, hash: setupHash(m.setup, decl(names)) });
  }
  return out;
}
