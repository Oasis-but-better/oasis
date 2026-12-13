// Hand-written guards: check required fields and their primitive types, ignore extra fields.

import { COMMAND_NAMES, REFRESH_KINDS } from "./commands.ts";
import { WORKER_PROVIDERS } from "./common.ts";
import { ENTITY_NAMES } from "./entities.ts";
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

const int = (min: number, max: number): V => (x) => num(x) && Number.isInteger(x) && x >= min && x <= max;
const idText: V = (x) => str(x) && x.length > 0 && x.length <= 128;
const provider = oneOf(...WORKER_PROVIDERS);
/** A GitHub username: 1 to 39 letters, digits or single hyphens, no leading or trailing hyphen. Also allows the `_` of enterprise managed users. */
export const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])|_(?=[A-Za-z0-9])){0,38}$/;
const githubLogin: V = (x) => str(x) && GITHUB_LOGIN_RE.test(x);
const gitSha: V = (x) => str(x) && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(x);
/** A branch name is checked by git itself; here only the shape that could pass as an option. */
const branchName: V = (x) => str(x) && x.length > 0 && x.length <= 255 && !x.startsWith("-");
/** A key in an env file's `KEY=value` line: a letter or `_`, then letters, digits, `_` or `.`. The parser, the guards and the writer all use this one rule. */
export const ENV_KEY_PATTERN = "[A-Za-z_][A-Za-z0-9_.]*";
export const ENV_KEY_RE = new RegExp(`^${ENV_KEY_PATTERN}$`);
const hostsShape: V = shape({ claude: opt(bool), agy: opt(bool) });

const commandArgs: Record<Command["cmd"], V> = {
  "workspace.create": shape({
    name: str,
    source: (x) =>
      isObj(x) &&
      ((x.kind === "github" && arr(str)(x.repos)) ||
        (x.kind === "new" && str(x.repo) && opt(bool)(x.private)) ||
        (x.kind === "folder" && str(x.path)) ||
        x.kind === "empty"),
    hosts: opt(hostsShape),
  }),
  "workspace.update": shape({
    workspace: str,
    name: opt(str),
    checks: opt(rec((v) => v === null || str(v))),
    hosts: opt(hostsShape),
  }),
  "workspace.archive": shape({ workspace: str }),
  "workspace.restore": shape({ workspace: str }),
  "workspace.delete": shape({ workspace: str, force: opt(bool), keep_files: opt(bool) }),
  "workspace.inspect": shape({ workspace: str }),
  "workspace.open_session": shape({ workspace: str, harness: oneOf("claude", "agy") }),
  "repo.add": shape({ workspace: str, repo: str, create: opt(bool), private: opt(bool) }),
  "repo.attach_github": shape({ workspace: str, path: opt(str), repo: str, private: opt(bool), create: opt(bool) }),
  "repo.remove": shape({ workspace: str, repo: str }),
  "settings.update": shape({
    user_name: opt(str),
    merge_method: opt(oneOf("merge", "squash", "rebase")),
    keep_awake: opt(oneOf("off", "while_working", "always", "timed")),
    keep_awake_minutes: opt((x) => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 1440),
    keep_awake_on_battery: opt(bool),
    delete_branch: opt(bool),
    worker_homes: opt(recOf(provider, (v) => v === null || str(v))),
    serve_claude: opt(bool),
    serve_agy: opt(bool),
  }),
  "pr.merge": shape({ workspace: str, repo: str, number: num, method: opt(oneOf("squash", "merge", "rebase")), delete_branch: opt(bool) }),
  "pr.close": shape({ workspace: str, repo: str, number: num, delete_branch: opt(bool) }),
  "pr.review_ack": shape({ id: str }),
  "repo.fetch": shape({ workspace: str, repo: str }),
  "repo.pull": shape({ workspace: str, repo: str }),
  "repo.checkout": shape({ workspace: str, repo: str, branch: str }),
  "repo.run_check": shape({ workspace: str, repo: str }),
  "repo.overview": shape({ workspace: str, repo: str, fresh: opt(bool) }),
  "repo.prs": shape({ workspace: str, repo: str, state: oneOf("open", "merged", "closed"), cursor: opt(str), fresh: opt(bool) }),
  "pr.view": shape({ workspace: str, repo: str, number: num, fresh: opt(bool) }),
  "github.repos": shape({ fresh: opt(bool) }),
  "gh.asset": shape({ url: (x) => str(x) && (x as string).length <= 4096 }),
  "fs.browse": shape({ path: opt(str) }),
  "fs.list": shape({ workspace: str, path: str, hidden: opt(bool) }),
  "fs.read": shape({ workspace: str, path: str, offset: opt(num) }),
  "repo.graph": shape({ workspace: str, repo: str, cursor: opt(str), fresh: opt(bool) }),
  "repo.commit": shape({ workspace: str, repo: str, sha: str }),
  "device.revoke": shape({ device: str, token: opt(str) }),
  "workspace.status": shape({ workspace: idText }),
  "env.status": shape({ workspace: str, repo: str }),
  "env.reveal": shape({ workspace: str, repo: str, path: str }),
  // Exactly one of `values` (keys to change) and `content` (the whole new file).
  "env.set": (x) => shape({
    workspace: str, repo: str, path: str,
    values: opt(recOf((k) => str(k) && ENV_KEY_RE.test(k), (v) => v === null || str(v))),
    content: opt(str),
    exclude: opt(bool),
  })(x) && ((x as { values?: unknown }).values === undefined) !== ((x as { content?: unknown }).content === undefined),
  "env.template": shape({
    workspace: str, repo: str, path: str,
    add: opt(arr((k) => str(k) && ENV_KEY_RE.test(k as string))),
    remove: opt(arr((k) => str(k) && ENV_KEY_RE.test(k as string))),
  }),
  "machine.display_off": isObj,
  "github.switch": shape({ login: githubLogin }),
  "factory.start": shape({
    workspace: str,
    repo: str,
    sandbox: opt(oneOf("seatbelt", "docker", "no-sandbox")),
    max_concurrency: opt(int(1, 8)),
    max_iterations: opt(int(1, 50)),
    auto_merge: opt(bool),
    model: opt(str),
  }),
  "factory.stop": shape({ workspace: str, repo: str }),
  "factory.retry": shape({ id: str }),
  "factory.merge": shape({ id: str }),
  "refresh": shape({ what: opt(arr(oneOf(...REFRESH_KINDS))) }),
};

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function parseJson(text: string): Result<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return fail("invalid JSON");
  }
}

export function parseCommandFrame(x: unknown): Result<TypedCommandFrame> {
  if (!isObj(x) || x.type !== "command") return fail("not a command frame");
  if (!str(x.id) || x.id === "") return fail("command id must be a non-empty string");
  if (!str(x.cmd) || !(COMMAND_NAMES as readonly string[]).includes(x.cmd)) return fail(`unknown command: ${String(x.cmd)}`);
  if (!commandArgs[x.cmd as Command["cmd"]](x.args)) return fail(`invalid args for ${x.cmd}`);
  return { ok: true, value: x as unknown as TypedCommandFrame };
}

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
      return shape({ token: opt(str), app_version: str })(x)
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

const isEntity = oneOf(...ENTITY_NAMES);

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
          machine: isObj, workspaces: arr(any),
          settings: isObj, peers: opt(arr(any)),
        })(x),
        "snapshot",
      );
    case "state":
      return ok(shape({ entity: isEntity, id: str, value: any })(x) && "value" in x, "state");
    case "ack":
      return ok(shape({ id: str, ok: bool, error: opt(str), result: opt(any) })(x), "ack");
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
