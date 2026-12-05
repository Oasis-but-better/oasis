// Hand-written guards: check required fields and their primitive types, ignore extra fields.

import { COMMAND_NAMES, DESKTOP_APP_PROVIDERS, REFRESH_KINDS } from "./commands.ts";
import { TERMINAL_LIMITS, WORKER_PROVIDERS } from "./common.ts";
import { ENTITY_NAMES } from "./entities.ts";
import { ATTACHMENT_LIMITS, BLOB_PUT_MAX_BYTES, INBOX_AGENTS, INBOX_FILTERS } from "./inbox.ts";
import type { Command } from "./commands.ts";
import { TERMINAL_DENY_REASONS, TERMINAL_END_REASONS } from "./frames.ts";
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
const base64 = (maxBytes: number): V => (x) => {
  if (!str(x) || x.length % 4 !== 0 || x.length > Math.ceil(maxBytes / 3) * 4) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(x)) return false;
  const pad = x.endsWith("==") ? 2 : x.endsWith("=") ? 1 : 0;
  return (x.length / 4) * 3 - pad <= maxBytes;
};
const cols = int(TERMINAL_LIMITS.minCols, TERMINAL_LIMITS.maxCols);
const rows = int(TERMINAL_LIMITS.minRows, TERMINAL_LIMITS.maxRows);

const terminalFrames: Record<string, V> = {
  "terminal.open": shape({ id: idText, workspace: idText, cols, rows }),
  "terminal.attach": shape({ id: idText, terminal: idText, cols, rows }),
  "terminal.input": shape({ terminal: idText, data: base64(TERMINAL_LIMITS.inputBytes) }),
  "terminal.resize": shape({ terminal: idText, cols, rows }),
  "terminal.detach": shape({ terminal: idText }),
  "terminal.close": shape({ terminal: idText }),
};

const provider = oneOf(...WORKER_PROVIDERS);
const agentName = oneOf(...INBOX_AGENTS);
const enabledFlag = shape({ enabled: bool });
const agentsMap: V = (x) => isObj(x) && Object.entries(x).every(([k, v]) => (INBOX_AGENTS as readonly string[]).includes(k) && enabledFlag(v));
const sha: V = (x) => str(x) && /^[0-9a-f]{64}$/.test(x);
const bodyText: V = (x) => str(x) && x.trim().length > 0 && x.length <= 100_000;
const optBodyText: V = (x) => str(x) && x.length <= 100_000;
const fileName: V = (x) => {
  if (!str(x) || x.length > 255) return false;
  const t = x.trim();
  return t.length > 0 && t !== "." && t !== ".." && !x.includes("/") && !x.includes("\\") && !x.includes("\0");
};
const attachmentRef: V = shape({ sha256: sha, name: opt(fileName) });
const attachmentRefs: V = (x) => Array.isArray(x) && x.length <= ATTACHMENT_LIMITS.files && x.every(attachmentRef);
const hasTextOrAttachments: V = (x) =>
  isObj(x) && str(x.text) && (x.text.trim().length > 0 || (Array.isArray(x.attachments) && x.attachments.length > 0));
/** A GitHub username: 1 to 39 letters, digits or single hyphens, no leading or trailing hyphen. Also allows the `_` of enterprise managed users. */
export const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])|_(?=[A-Za-z0-9])){0,38}$/;
const githubLogin: V = (x) => str(x) && GITHUB_LOGIN_RE.test(x);
const gitSha: V = (x) => str(x) && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(x);
/** A branch name is checked by git itself; here only the shape that could pass as an option. */
const branchName: V = (x) => str(x) && x.length > 0 && x.length <= 255 && !x.startsWith("-");
const handoffBranch: V = (x) => str(x) && /^oasis\/handoff\/[A-Za-z0-9._-]{1,120}$/.test(x) && !x.includes("..");
const handoffRepo = shape({ repo: idText, commit: gitSha, base: opt(gitSha), source_branch: opt(branchName), kind: oneOf("snapshot", "head") });
const handoffRef = shape({ machine: idText, thread: idText });
const pathList = opt((x) => Array.isArray(x) && x.length <= 100 && x.every(str));

const commandArgs: Record<Command["cmd"], V> = {
  "workspace.create": shape({
    name: str,
    source: (x) =>
      isObj(x) &&
      ((x.kind === "github" && arr(str)(x.repos)) ||
        (x.kind === "new" && str(x.repo) && opt(bool)(x.private)) ||
        (x.kind === "folder" && str(x.path))),
  }),
  "workspace.update": shape({
    workspace: str,
    name: opt(str),
    checks: opt(rec((v) => v === null || str(v))),
    agents: opt(agentsMap),
    preapproved: opt(shape({ checks: bool, push_pr: bool })),
  }),
  "workspace.archive": shape({ workspace: str }),
  "workspace.restore": shape({ workspace: str }),
  "workspace.delete": shape({ workspace: str, force: opt(bool) }),
  "workspace.inspect": shape({ workspace: str }),
  "workspace.open_app": shape({ workspace: str, provider: oneOf(...DESKTOP_APP_PROVIDERS) }),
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
  }),
  "pr.merge": shape({ workspace: str, repo: str, number: num, method: opt(oneOf("squash", "merge", "rebase")), delete_branch: opt(bool) }),
  "pr.close": shape({ workspace: str, repo: str, number: num, delete_branch: opt(bool) }),
  "repo.fetch": shape({ workspace: str, repo: str }),
  "repo.pull": shape({ workspace: str, repo: str }),
  "repo.checkout": shape({ workspace: str, repo: str, branch: str }),
  "repo.run_check": shape({ workspace: str, repo: str }),
  "repo.overview": shape({ workspace: str, repo: str, fresh: opt(bool) }),
  "repo.prs": shape({ workspace: str, repo: str, state: oneOf("open", "merged", "closed"), cursor: opt(str), fresh: opt(bool) }),
  "pr.view": shape({ workspace: str, repo: str, number: num, fresh: opt(bool) }),
  "github.repos": shape({ fresh: opt(bool) }),
  "fs.browse": shape({ path: opt(str) }),
  "fs.list": shape({ workspace: str, path: str, hidden: opt(bool) }),
  "fs.read": shape({ workspace: str, path: str, offset: opt(num) }),
  "repo.graph": shape({ workspace: str, repo: str, cursor: opt(str), fresh: opt(bool) }),
  "repo.commit": shape({ workspace: str, repo: str, sha: str }),
  "device.revoke": shape({ device: str }),
  "workspace.status": shape({ workspace: idText }),
  "handoff.save": shape({ workspace: idText, repos: opt((x) => Array.isArray(x) && x.length <= 100 && x.every(idText)) }),
  "handoff.receive": shape({
    workspace: idText,
    branch: handoffBranch,
    repos: (x) => Array.isArray(x) && x.length >= 1 && x.length <= 100 && x.every(handoffRepo),
    save_local: opt(bool),
  }),
  "inbox.send": (x) =>
    shape({ workspace: idText, agent: agentName, text: optBodyText, handoff_from: opt(handoffRef), attachments: opt(attachmentRefs) })(x) &&
    hasTextOrAttachments(x),
  "inbox.handoff_note": shape({ thread: idText, to: (x) => str(x) && x.trim().length > 0 && x.length <= 80 }),
  "inbox.handed_over": shape({ thread: idText, to: handoffRef }),
  "inbox.reply": (x) =>
    shape({ thread: idText, text: optBodyText, fresh: opt(bool), agent: opt(agentName), attachments: opt(attachmentRefs) })(x) &&
    hasTextOrAttachments(x),
  "inbox.done": shape({ thread: idText }),
  "inbox.reopen": shape({ thread: idText }),
  "inbox.forward": shape({ thread: idText, agent: agentName, note: opt(str) }),
  "inbox.read": shape({ thread: idText }),
  "inbox.threads": shape({ workspace: opt(idText), filter: oneOf(...INBOX_FILTERS), cursor: opt(str) }),
  "inbox.thread": shape({ thread: idText }),
  "inbox.session": shape({ thread: idText }),
  "inbox.search": shape({ workspace: opt(idText), query: (x) => str(x) && x.trim().length > 0 && x.length <= 500, limit: opt(int(1, 50)) }),
  "blob.read": shape({ sha256: sha, offset: opt(int(0, Number.MAX_SAFE_INTEGER)) }),
  "blob.put": shape({ name: fileName, data: base64(BLOB_PUT_MAX_BYTES) }),
  "agent.reply": shape({ markdown: (x) => str(x) && x.length <= 200_000, attachments: pathList, pr_url: opt(str) }),
  "agent.ask": shape({ markdown: (x) => str(x) && x.length <= 200_000, attachments: pathList }),
  "agent.search": shape({ query: (x) => str(x) && x.length <= 500, limit: opt(int(1, 50)) }),
  "machine.display_off": isObj,
  "github.switch": shape({ login: githubLogin }),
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
    case "terminal.open":
    case "terminal.attach":
    case "terminal.input":
    case "terminal.resize":
    case "terminal.detach":
    case "terminal.close":
      // The error never holds the frame: it can carry terminal input.
      return terminalFrames[x.type]!(x) ? { ok: true, value: x as unknown as ClientFrame } : fail(`invalid ${x.type} frame`);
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
          plan_limits: arr(any), settings: isObj, peers: opt(arr(any)),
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
    case "terminal.opened":
      return ok(shape({ id: str, terminal: str, workspace: str, reattached: bool, replay: opt(str) })(x), "terminal.opened");
    case "terminal.denied":
      return ok(shape({ id: str, reason: oneOf(...TERMINAL_DENY_REASONS), message: str })(x), "terminal.denied");
    case "terminal.output":
      return ok(shape({ terminal: str, seq: num, data: str })(x), "terminal.output");
    case "terminal.exit":
      return ok(shape({ terminal: str, reason: oneOf(...TERMINAL_END_REASONS), code: opt(num) })(x), "terminal.exit");
    default:
      return fail(`unknown server frame type: ${String(x.type)}`);
  }
}
