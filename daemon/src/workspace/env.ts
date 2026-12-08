// Env files of a repo: parse and write `.env` text, find the files, check the git rules, and the four env commands.
// A value is read from or written to the `.env` file and nowhere else: not the store, the bus, a log or an error.

import { randomBytes } from "node:crypto";
import { chmod, lstat, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { CommandArgs, EnvFile, EnvKey, RepoEnv, RepoEnvSummary, Workspace } from "../contract/index.ts";
import { ENV_KEY_PATTERN, ENV_KEY_RE } from "../contract/guards.ts";
import type { Bus, Clock } from "../core/index.ts";
import { excludeLocally, isIgnored, isTracked } from "../github/git.ts";
import type { Store } from "../store/index.ts";

// ---- Parser and writer ----

export type DotenvLine =
  | { kind: "other"; text: string }
  | { kind: "pair"; text: string; key: string; value: string; exported: boolean };

const PAIR = new RegExp(`^\\s*(export\\s+)?(${ENV_KEY_PATTERN})\\s*=(\\s*)(.*)$`);
const PAIR_PREFIX = new RegExp(`^\\s*(?:export\\s+)?${ENV_KEY_PATTERN}\\s*=\\s*`);

/** Index of the closing quote in `body` (the text after the opening one), or -1. */
function closeQuote(body: string, quote: string): number {
  if (quote === "'") return body.indexOf("'");
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\") i++;
    else if (body[i] === '"') return i;
  }
  return -1;
}

const UNESCAPE: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

/** Lines of `text`, split on `\n`. A quoted value may span lines; it stays one entry. `serializeDotenv` gives `text` back. */
export function parseDotenv(text: string): DotenvLine[] {
  const phys = text.split("\n");
  const out: DotenvLine[] = [];
  for (let i = 0; i < phys.length; i++) {
    const line = phys[i]!;
    const core = line.endsWith("\r") ? line.slice(0, -1) : line;
    const m = PAIR.exec(core);
    if (!m) {
      out.push({ kind: "other", text: line });
      continue;
    }
    const [, exp, key, gap, rest] = m as unknown as [string, string | undefined, string, string, string];
    const quote = rest[0];
    if (quote === "'" || quote === '"') {
      let body = rest.slice(1) + line.slice(core.length);
      let last = i;
      let end = closeQuote(body, quote);
      while (end < 0 && last + 1 < phys.length) {
        body += "\n" + phys[++last];
        end = closeQuote(body, quote);
      }
      if (end < 0) {
        out.push({ kind: "other", text: line });
        continue;
      }
      const raw = body.slice(0, end);
      const value = quote === "'" ? raw : raw.replace(/\\([nrt"\\])/g, (_m, c: string) => UNESCAPE[c]!);
      out.push({ kind: "pair", text: phys.slice(i, last + 1).join("\n"), key, value, exported: exp !== undefined });
      i = last;
      continue;
    }
    const value = gap !== "" && rest.startsWith("#") ? "" : rest.replace(/\s+#.*$/, "").trim();
    out.push({ kind: "pair", text: line, key, value, exported: exp !== undefined });
  }
  return out;
}

export const serializeDotenv = (lines: readonly DotenvLine[]): string => lines.map((l) => l.text).join("\n");

/** The value as it is written after `=`: bare, single-quoted, or double-quoted. */
export function encodeValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+,=%-]*$/.test(value)) return value;
  if (!/['\\\n]/.test(value)) return `'${value}'`;
  return `"${value.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`))}"`;
}

export const ENV_MAX_VALUE = 64 * 1024;
export const ENV_MAX_KEYS = 200;

/** Throws without naming a value. */
export function validateEnvValues(values: Record<string, string | null>): void {
  const keys = Object.keys(values);
  if (keys.length > ENV_MAX_KEYS) throw new Error(`too many keys: ${keys.length} (most ${ENV_MAX_KEYS})`);
  for (const k of keys) {
    if (!ENV_KEY_RE.test(k)) throw new Error(`bad env key: ${k}`);
    const v = values[k];
    if (v === null) continue;
    if (typeof v !== "string") throw new Error(`value for ${k} must be a string or null`);
    if (Buffer.byteLength(v) > ENV_MAX_VALUE) throw new Error(`value for ${k} is longer than 64 KiB`);
    if (v.includes("\0")) throw new Error(`value for ${k} has a NUL byte`);
  }
}

export const ENV_MAX_FILE = 256 * 1024;

/**
 * A whole `.env` file as typed (`env.set` with `content`): at most 256 KiB, no NUL, and every line a `KEY=value` pair
 * whose key passes the key rule, a comment or blank. Throws with a line number and never with a value.
 */
export function validateEnvContent(content: string): void {
  if (Buffer.byteLength(content) > ENV_MAX_FILE) throw new Error("file is longer than 256 KiB");
  if (content.includes("\0")) throw new Error("file has a NUL byte");
  let line = 1;
  for (const l of parseDotenv(content)) {
    const t = l.text.trim();
    if (l.kind === "other" && t !== "" && !t.startsWith("#")) {
      const key = /^(?:export\s+)?([^=\s#]+)\s*=/.exec(t)?.[1];
      // The text is never echoed: a broken line may be part of a value.
      if (key && !ENV_KEY_RE.test(key)) throw new Error(`line ${line}: a key must start with a letter or _ and hold only letters, digits, _ or .`);
      if (key) throw new Error(`line ${line}: a quote is not closed`);
      throw new Error(`line ${line} is not KEY=value or a comment`);
    }
    line += l.text.split("\n").length;
  }
}

/** The ` # note` after a value (unquoted or quoted), kept when the value changes. */
function inlineComment(raw: string): string {
  const r = raw.replace(/\r$/, "");
  if (r.startsWith("#")) return ` ${r}`; // an empty value: `KEY= # note`
  const m = /^(["'])(?:\\.|(?!\1).)*\1(\s+#.*)$/.exec(r) ?? /^[^"'][^#]*?(\s+#.*)$/.exec(r);
  return m ? (m[2] ?? m[1] ?? "") : "";
}

/** A string replaces the value on every line with that key (keeping `export`); null removes them; a new key goes at the end. */
export function setDotenvValues(lines: readonly DotenvLine[], values: Record<string, string | null>): DotenvLine[] {
  validateEnvValues(values);
  let out = [...lines];
  const cr = lines.some((l) => l.text.endsWith("\r")) ? "\r" : ""; // a new line follows the file's line ending
  for (const [key, v] of Object.entries(values)) {
    if (v === null) {
      out = out.filter((l) => !(l.kind === "pair" && l.key === key));
      continue;
    }
    let found = false;
    out = out.map((l): DotenvLine => {
      if (l.kind !== "pair" || l.key !== key) return l;
      found = true;
      const raw = PAIR_PREFIX.exec(l.text)?.[0] ?? `${key}=`;
      // `KEY= # note`: the space before `#` belongs to the comment, not the prefix.
      const prefix = l.text.slice(raw.length).startsWith("#") ? raw.trimEnd() : raw;
      return { ...l, text: `${prefix}${encodeValue(v)}${inlineComment(l.text.slice(raw.length))}${l.text.endsWith("\r") ? "\r" : ""}`, value: v };
    });
    if (found) continue;
    const at = out.length > 0 && out[out.length - 1]!.kind === "other" && out[out.length - 1]!.text === "" ? out.length - 1 : out.length;
    out.splice(at, 0, { kind: "pair", text: `${key}=${encodeValue(v)}${cr}`, key, value: v, exported: false });
  }
  return out;
}

/** Key to value; a repeated key: the last line wins. */
function valuesOf(lines: readonly DotenvLine[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of lines) if (l.kind === "pair") m.set(l.key, l.value);
  return m;
}

// ---- Where the files are ----

export interface EnvTarget {
  /** The `.env` path, relative to the repo, with `/`. */
  path: string;
  template?: string;
}

const TEMPLATES = [".env.example", ".env.sample", ".env.template"];
const SKIP_DIRS = new Set(["node_modules", "venv"]);
export const ENV_MAX_FILES = 20;
const ENV_DEPTH = 2;

/** `.env` targets in the repo root and its folders to depth 2: each template's `.env`, and any `.env` with no template. */
export async function discoverEnvFiles(repoDir: string): Promise<EnvTarget[]> {
  const found: EnvTarget[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    const ents = await readdir(join(repoDir, rel), { withFileTypes: true }).catch(() => []);
    const files = new Set(ents.filter((e) => e.isFile()).map((e) => e.name));
    const template = TEMPLATES.find((t) => files.has(t));
    const at = (name: string) => (rel ? `${rel}/${name}` : name);
    if (template || files.has(".env")) found.push({ path: at(".env"), ...(template ? { template: at(template) } : {}) });
    if (depth >= ENV_DEPTH) return;
    for (const e of ents) {
      if (e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) await walk(at(e.name), depth + 1);
    }
  };
  await walk("", 0);
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).slice(0, ENV_MAX_FILES);
}

/** The absolute path for `rel`, and `rel` relative to the repo. Refuses what leaves the repo or is not a plain `.env` file. */
export async function resolveEnvTarget(repoDir: string, rel: string): Promise<{ abs: string; rel: string }> {
  const refuse = () => new Error(`path not allowed: ${rel}`);
  if (rel === "" || isAbsolute(rel) || rel.split(/[\\/]/).some((s) => s === ".." || s.toLowerCase() === ".git") || basename(rel) !== ".env") throw refuse();
  const root = await realpath(repoDir);
  const parent = await realpath(join(root, dirname(rel))).catch(() => { throw refuse(); });
  if (parent !== root && !parent.startsWith(root + sep)) throw refuse();
  // Checked again after symlinks resolve, case-insensitively (APFS): never inside a .git folder.
  if (relative(root, parent).split(sep).some((s) => s.toLowerCase() === ".git")) throw refuse();
  const abs = join(parent, ".env");
  const st = await lstat(abs).catch(() => undefined);
  if (st && !st.isFile()) throw refuse();
  return { abs, rel: relative(root, abs).split(sep).join("/") };
}

/** Write through a 0600 temp file in the same folder, then rename over the target and chmod 0600. */
export async function writeEnvFile(abs: string, content: string | Buffer, mode = 0o600): Promise<void> {
  const tmp = join(dirname(abs), `.${basename(abs)}.oasis-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fh = await open(tmp, "wx", mode);
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, abs);
    await chmod(abs, mode);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

// ---- Status ----

const readText = (abs: string): Promise<string | undefined> => readFile(abs, "utf8").catch(() => undefined);
/** As readText, but a symlink reads as missing: status never follows a link out of the repo. */
const readPlain = async (abs: string): Promise<string | undefined> => ((await lstat(abs).catch(() => undefined))?.isFile() ? readText(abs) : undefined);

async function describeFile(repoDir: string, t: EnvTarget, git: boolean): Promise<EnvFile> {
  const env = await readPlain(join(repoDir, t.path));
  const tpl = t.template ? await readPlain(join(repoDir, t.template)) : undefined;
  const have = valuesOf(parseDotenv(env ?? ""));
  const keys: EnvKey[] = [];
  const seen = new Set<string>();
  for (const l of parseDotenv(tpl ?? "")) {
    if (l.kind !== "pair" || seen.has(l.key)) continue;
    seen.add(l.key);
    keys.push({ key: l.key, set: (have.get(l.key) ?? "") !== "", in_template: true, in_env: have.has(l.key) });
  }
  for (const [key, value] of have) if (!seen.has(key)) keys.push({ key, set: value !== "", in_template: false, in_env: true });
  const flag = (fn: (dir: string, rel: string) => Promise<boolean>) => (git ? fn(repoDir, t.path).catch(() => false) : Promise.resolve(false));
  return {
    path: t.path, ...(t.template ? { template: t.template } : {}), exists: env !== undefined,
    ignored: await flag(isIgnored), tracked: await flag(isTracked), keys,
  };
}

/** Every env file of the repo with its keys and git flags. No values. */
export async function envFiles(repoDir: string): Promise<EnvFile[]> {
  const out: EnvFile[] = [];
  for (const t of await discoverEnvFiles(repoDir)) out.push(await describeFile(repoDir, t, true));
  return out;
}

/** Counts only (no git calls): what the workspace frame carries. */
export async function envSummary(repoDir: string): Promise<RepoEnvSummary> {
  let set = 0;
  let total = 0;
  const targets = await discoverEnvFiles(repoDir);
  for (const t of targets) {
    const f = await describeFile(repoDir, t, false);
    total += f.keys.length;
    set += f.keys.filter((k) => k.set).length;
  }
  return { files: targets.length, set, total };
}

// ---- Read and write ----

/** The values of one `.env` file, and its text as written (for the app's file editor). A missing file has none. */
export async function revealEnv(repoDir: string, path: string): Promise<{ path: string; values: Record<string, string>; content: string }> {
  const { abs, rel } = await resolveEnvTarget(repoDir, path);
  const content = (await readText(abs)) ?? "";
  return { path: rel, values: Object.fromEntries(valuesOf(parseDotenv(content))), content };
}

/**
 * Change keys in one `.env` file (`values`), or replace the whole file (`content`, exactly one of the two).
 * A tracked file is refused; so is an unignored one, unless `exclude` adds it to the local git exclude.
 */
export async function setEnv(
  repoDir: string,
  a: { path: string; values?: Record<string, string | null>; content?: string; exclude?: boolean },
): Promise<EnvFile> {
  if ((a.values === undefined) === (a.content === undefined)) throw new Error("env.set needs values or content, not both");
  if (a.content !== undefined) validateEnvContent(a.content);
  else validateEnvValues(a.values!);
  const { abs, rel } = await resolveEnvTarget(repoDir, a.path);
  const current = await readText(abs);
  if (current === undefined && a.values && Object.values(a.values).every((v) => v === null)) {
    // Nothing to remove from a missing file: write nothing, so no empty `.env` appears.
    return describeFile(repoDir, (await discoverEnvFiles(repoDir)).find((t) => t.path === rel) ?? { path: rel }, true);
  }
  if (await isTracked(repoDir, rel)) throw new Error(`env_tracked: ${rel} is tracked by git`);
  if (!(await isIgnored(repoDir, rel))) {
    if (a.exclude !== true) throw new Error(`env_not_ignored: ${rel} is not ignored by git`);
    await excludeLocally(repoDir, rel);
  }
  const next = a.content ?? serializeDotenv(setDotenvValues(parseDotenv(current ?? ""), a.values!));
  await writeEnvFile(abs, next);
  const target = (await discoverEnvFiles(repoDir)).find((t) => t.path === rel) ?? { path: rel };
  return describeFile(repoDir, target, true);
}

/**
 * Add or remove key names in the template next to a `.env`: `add` appends `KEY=` lines (a key already there is skipped),
 * `remove` deletes every line of a key. Creates `.env.example` when there is no template and `add` is not empty.
 * The template is meant to be tracked, so its git state is not checked. It never gets a value, and Oasis never stages it.
 */
export async function templateEnv(repoDir: string, a: { path: string; add?: string[]; remove?: string[] }): Promise<EnvFile> {
  const add = [...new Set(a.add ?? [])];
  const remove = [...new Set(a.remove ?? [])];
  validateEnvValues(Object.fromEntries([...add, ...remove].map((k) => [k, null])));
  const { abs, rel } = await resolveEnvTarget(repoDir, a.path);
  const dir = dirname(abs);
  let tpl: string | undefined;
  for (const name of TEMPLATES) {
    const st = await lstat(join(dir, name)).catch(() => undefined);
    if (!st) continue;
    if (!st.isFile()) throw new Error(`path not allowed: ${dirname(rel) === "." ? name : `${dirname(rel)}/${name}`}`);
    tpl = join(dir, name);
    break;
  }
  if (!tpl && add.length > 0) tpl = join(dir, ".env.example");
  if (tpl) {
    const text = (await readText(tpl)) ?? "";
    const lines = parseDotenv(text);
    const have = new Set(lines.flatMap((l) => (l.kind === "pair" ? [l.key] : [])));
    const fresh = add.filter((k) => !have.has(k) || remove.includes(k));
    let next = setDotenvValues(lines, Object.fromEntries(remove.map((k) => [k, null])));
    if (fresh.length > 0) next = setDotenvValues(next, Object.fromEntries(fresh.map((k) => [k, ""])));
    const out = serializeDotenv(next);
    if (out !== text || !(await lstat(tpl).then(() => true, () => false))) {
      const mode = await lstat(tpl).then((s) => s.mode & 0o777, () => 0o644);
      await writeEnvFile(tpl, out, mode);
    }
  }
  const target = (await discoverEnvFiles(repoDir)).find((t) => t.path === rel) ?? { path: rel };
  return describeFile(repoDir, target, true);
}

/** After a fresh clone: copy each template to its `.env` when git ignores that path and no `.env` exists. Best effort per file. */
export async function seedEnvFromTemplates(repoDir: string): Promise<void> {
  for (const t of await discoverEnvFiles(repoDir)) {
    if (!t.template) continue;
    try {
      const { abs, rel } = await resolveEnvTarget(repoDir, t.path);
      if (await lstat(abs).then(() => true, () => false)) continue;
      if (!(await isIgnored(repoDir, rel)) || (await isTracked(repoDir, rel))) continue;
      await writeEnvFile(abs, await readFile(join(repoDir, t.template)));
    } catch {
      /* skip this file */
    }
  }
}

// ---- The commands ----

export interface EnvService {
  status(a: CommandArgs<"env.status">): Promise<RepoEnv>;
  reveal(a: CommandArgs<"env.reveal">): Promise<{ path: string; values: Record<string, string>; content: string }>;
  set(a: CommandArgs<"env.set">): Promise<{ file: EnvFile }>;
  template(a: CommandArgs<"env.template">): Promise<{ file: EnvFile }>;
}

/** The four env commands over the workspaces in the store. `set` publishes the new key flags (never values) as `repo_env`. */
export function createEnvService(deps: { store: Store; bus: Bus; clock: Clock }): EnvService {
  const dirOf = (workspace: string, repo: string): string => {
    const ws = deps.store.get<Workspace>("workspaces", workspace);
    if (!ws) throw new Error(`unknown workspace: ${workspace}`);
    const r = ws.repos.find((x) => x.id === repo);
    if (!r) throw new Error(`unknown repo in ${workspace}: ${repo}`);
    return r.path;
  };
  const status = async (a: CommandArgs<"env.status">): Promise<RepoEnv> => ({
    workspace: a.workspace, repo: a.repo, files: await envFiles(dirOf(a.workspace, a.repo)), read_at: deps.clock.now().toISOString(),
  });
  return {
    status,
    reveal: (a) => revealEnv(dirOf(a.workspace, a.repo), a.path),
    async set(a) {
      const file = await setEnv(dirOf(a.workspace, a.repo), {
        path: a.path, ...(a.content !== undefined ? { content: a.content } : { values: a.values ?? {} }), ...(a.exclude ? { exclude: true } : {}),
      });
      deps.bus.emit("state", { entity: "repo_env", id: `${a.workspace}|${a.repo}`, value: await status(a) });
      return { file };
    },
    async template(a) {
      const file = await templateEnv(dirOf(a.workspace, a.repo), { path: a.path, ...(a.add ? { add: a.add } : {}), ...(a.remove ? { remove: a.remove } : {}) });
      deps.bus.emit("state", { entity: "repo_env", id: `${a.workspace}|${a.repo}`, value: await status(a) });
      return { file };
    },
  };
}
