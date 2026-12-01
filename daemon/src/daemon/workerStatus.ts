// What each worker CLI on this Mac really is: installed or not, its version, whether it is signed in, how, and
// the plan the vendor reports. Read from the CLIs themselves, never assumed. Sent in the snapshot as `worker_clis`
// and again whenever a check changes something. Secrets never leave this file: tokens are decoded for their plan
// claim only.

import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerCliStatus, WorkerModel, WorkerProvider } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { agyUsageOk } from "../cli/checks.ts";
import { readDesktopApp, resolveCli, type AppFs } from "./desktopApps.ts";
import { HOME_ENV } from "./workerHomes.ts";

interface AcpAgent {
  provider: WorkerProvider;
  bin: string;
  account: string;
  authHint: string;
  args(cwd: string): string[];
}

const ACP_KIMI: AcpAgent = {
  provider: "kimi",
  bin: "kimi",
  account: "Kimi account",
  authHint: "Run kimi on the Mac and sign in (/login)",
  args: () => ["acp"],
};

function acpModels(res: Record<string, unknown>): WorkerModel[] {
  const raw = (res.models as { availableModels?: unknown[] } | undefined)?.availableModels;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((m) => {
    const o = m as { modelId?: unknown; name?: unknown };
    return typeof o.modelId === "string" ? [{ id: o.modelId, name: typeof o.name === "string" ? o.name : o.modelId }] : [];
  });
}

/** Where one probe runs: the program to run (the CLI on PATH, else the one in the vendor's app), the user's home, the CLI's config folder (`worker_homes`) when set, and the env that points at it. */
interface ProbeEnv {
  bin: string;
  home: string;
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

interface Probe {
  provider: WorkerProvider;
  bin: string;
  hint: string;
  /** What to install when neither the desktop app nor the CLI is there: the app first, then the CLI. */
  install: string;
  /** What to say when the desktop app is installed but no CLI was found. */
  appOnly: string;
  /** Reads sign-in and plan; runs only when the CLI is installed. */
  signIn(run: Runner, at: ProbeEnv): Promise<Pick<WorkerCliStatus, "signed_in" | "account" | "plan" | "email">>;
  /** The models the CLI can run on. Read from the CLI or its own files; never invented. */
  models(run: Runner, at: ProbeEnv): Promise<Pick<WorkerCliStatus, "models" | "current_model">>;
}

/** "pro" → "Pro", "max_20x" → "Max 20x". */
const title = (s: string): string => s.split(/[_\s-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

/** The JSON payload of a JWT, unverified: only for display claims such as a plan name. */
function jwtClaims(token: string): Record<string, unknown> | undefined {
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Claude Code takes an alias or a full id after `--model`; it has no list command, so the aliases it documents. */
export const CLAUDE_MODELS: readonly WorkerModel[] = [
  { id: "opus", name: "Opus" },
  { id: "sonnet", name: "Sonnet" },
  { id: "haiku", name: "Haiku" },
];

/** `agy models`: one `<id>\t<name>` line per model after a "Fetching…" line. */
export function parseAgyModels(text: string): WorkerModel[] {
  const out: WorkerModel[] = [];
  for (const line of text.split("\n")) {
    const [id, name] = line.split("\t").map((s) => s.trim());
    if (id && name && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) out.push({ id, name });
  }
  return out;
}

/** The `model = "…"` line of Codex's config.toml (top level only; no secrets live on it). */
export function codexConfigModel(toml: string): string | undefined {
  for (const line of toml.split("\n")) {
    if (/^\s*\[/.test(line)) return undefined; // a table starts: the top level is over
    const m = /^\s*model\s*=\s*"([^"]+)"/.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/** Codex's own cache of the models its server offers (`~/.codex/models_cache.json`); only entries it lists. */
export function codexCachedModels(json: string): WorkerModel[] {
  try {
    const doc = JSON.parse(json) as { models?: { slug?: unknown; display_name?: unknown; visibility?: unknown }[] };
    return (doc.models ?? []).flatMap((m) =>
      m.visibility === "list" && typeof m.slug === "string" ? [{ id: m.slug, name: typeof m.display_name === "string" ? m.display_name : m.slug }] : [],
    );
  } catch {
    return [];
  }
}

export const PROBES: readonly Probe[] = [
  {
    provider: "claude-code", bin: "claude", hint: "Run claude auth login on the Mac",
    install: "Install the Claude app on the Mac, or the claude CLI",
    appOnly: "The Claude app is installed, but no claude CLI was found. Install the claude CLI on the Mac",
    async signIn(run, at) {
      const r = await run.run(at.bin, ["auth", "status"], { timeoutMs: 20_000, ...(at.env ? { env: at.env } : {}) });
      try {
        const j = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string; email?: string };
        if (!j.loggedIn) return { signed_in: false };
        const plan = j.subscriptionType ? title(j.subscriptionType) : undefined;
        const email = typeof j.email === "string" && j.email.includes("@") ? j.email : undefined;
        return { signed_in: true, account: j.authMethod === "claude.ai" ? "Claude account" : "API key", ...(plan ? { plan } : {}), ...(email ? { email } : {}) };
      } catch {
        return { signed_in: r.code === 0 };
      }
    },
    async models() {
      return { models: [...CLAUDE_MODELS] };
    },
  },
  {
    provider: "codex", bin: "codex", hint: "Run codex login on the Mac",
    install: "Install the ChatGPT app (it includes Codex) on the Mac, or the codex CLI",
    appOnly: "The ChatGPT app is installed, but no codex CLI was found. Install the codex CLI on the Mac",
    async signIn(run, at) {
      const r = await run.run(at.bin, ["login", "status"], { timeoutMs: 20_000, ...(at.env ? { env: at.env } : {}) });
      const text = `${r.stdout}\n${r.stderr}`;
      if (r.code !== 0 || !/logged in/i.test(text)) return { signed_in: false };
      if (!/chatgpt/i.test(text)) return { signed_in: true, account: "API key" };
      // The ChatGPT plan is a claim in the stored id token.
      let plan: string | undefined;
      let email: string | undefined;
      try {
        const auth = JSON.parse(await readFile(join(at.dir ?? join(at.home, ".codex"), "auth.json"), "utf8")) as { tokens?: { id_token?: string } };
        const claims = auth.tokens?.id_token ? jwtClaims(auth.tokens.id_token) : undefined;
        const p = (claims?.["https://api.openai.com/auth"] as { chatgpt_plan_type?: string } | undefined)?.chatgpt_plan_type;
        if (p) plan = title(p);
        if (typeof claims?.email === "string" && claims.email.includes("@")) email = claims.email;
      } catch {
        // no readable auth file: signed in, plan unknown
      }
      return { signed_in: true, account: "ChatGPT account", ...(plan ? { plan } : {}), ...(email ? { email } : {}) };
    },
    async models(_run, at) {
      const read = (f: string) => readFile(join(at.dir ?? join(at.home, ".codex"), f), "utf8").catch(() => "");
      const current = codexConfigModel(await read("config.toml"));
      const models = codexCachedModels(await read("models_cache.json"));
      if (current && !models.some((m) => m.id === current)) models.unshift({ id: current, name: current });
      return { models, ...(current ? { current_model: current } : {}) };
    },
  },
  {
    provider: "antigravity", bin: "agy", hint: "Open agy on the Mac and sign in",
    install: "Install the Antigravity app and the agy CLI on the Mac",
    appOnly: "The Antigravity app is installed. Oasis also needs the agy CLI on the Mac for sign-in and usage",
    async signIn(run, at) {
      // `/usage` runs no model; it reports quota only when signed in. The CLI does not report a tier.
      const r = await run.run(at.bin, ["-p", "/usage", "--output-format", "json"], { timeoutMs: 40_000 });
      return r.code === 0 && agyUsageOk(r.stdout) ? { signed_in: true, account: "Google account" } : { signed_in: false };
    },
    async models(run, at) {
      const r = await run.run(at.bin, ["models"], { timeoutMs: 40_000 });
      return { models: r.code === 0 ? parseAgyModels(r.stdout) : [] };
    },
  },
  acpProbe(ACP_KIMI),
];

/**
 * An ACP agent's sign-in and models without a model call: `initialize` then `session/new` in a temp folder. A signed-in
 * agent answers `session/new` with a session (and `models.availableModels`); a signed-out one with an auth error
 * (Gemini CLI 0.34, now removed, said "Gemini API key is missing or not configured"). Agents may print logs on
 * stdout too; only JSON-RPC lines count.
 */
export async function acpSessionProbe(run: Runner, agent: AcpAgent): Promise<{ signed_in: boolean; models: WorkerModel[] }> {
  const cwd = tmpdir();
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "oasis", version: "0" } } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = await run.run(agent.bin, agent.args(cwd), { cwd, input, timeoutMs: 40_000 });
  for (const line of r.stdout.split("\n")) {
    let m: { id?: unknown; result?: Record<string, unknown>; error?: { message?: string } };
    try {
      m = JSON.parse(line) as typeof m;
    } catch {
      continue;
    }
    if (m.id !== 2) continue;
    if (m.result) return { signed_in: true, models: acpModels(m.result) };
    return { signed_in: false, models: [] };
  }
  return { signed_in: false, models: [] };
}

/** Kimi CLI: from the ACP table (workers/acp.ts). */
function acpProbe(agent: AcpAgent): Probe {
  let last: Promise<{ signed_in: boolean; models: WorkerModel[] }> | undefined;
  return {
    provider: agent.provider, bin: agent.bin, hint: agent.authHint,
    install: `Install ${agent.bin} on the Mac`, appOnly: `Install ${agent.bin} on the Mac`,
    async signIn(run) {
      last = acpSessionProbe(run, agent);
      const r = await last;
      return r.signed_in ? { signed_in: true, account: agent.account } : { signed_in: false };
    },
    async models(run) {
      const r = await (last ?? acpSessionProbe(run, agent));
      last = undefined;
      return { models: r.models };
    },
  };
}

/**
 * `dir`: the CLI's config folder from `worker_homes` (already expanded). The probe then runs with that folder's
 * variable (`HOME_ENV`), so it reports the account a worker run would use.
 */
export async function probeWorkerCli(run: Runner, p: Probe, now: Date, home = homedir(), dir?: string, fs?: AppFs): Promise<WorkerCliStatus> {
  const [{ bin, version: v }, app] = await Promise.all([resolveCli(run, p.provider, p.bin, fs, home), readDesktopApp(run, p.provider, fs, home)]);
  const base = { provider: p.provider, checked_at: now.toISOString(), ...(dir ? { config_dir: dir } : {}), ...(app ? { app } : {}) };
  if (v.notFound || v.code !== 0) return { ...base, installed: false, signed_in: false, hint: app ? p.appOnly : p.install };
  const version = /\d+\.\d+(\.\d+)?/.exec(v.stdout)?.[0];
  const name = HOME_ENV[p.provider];
  const at: ProbeEnv = { bin, home, ...(dir && name ? { dir, env: { ...process.env, [name]: dir } } : {}) };
  const s = await p.signIn(run, at);
  const m = await p.models(run, at).catch(() => ({}) as Awaited<ReturnType<Probe["models"]>>);
  const signInHint = bin === p.bin ? p.hint : p.hint.replace(p.bin, () => `"${bin}"`);
  const hint = dir && name ? `${signInHint} with ${name}=${dir}` : signInHint;
  return { ...base, installed: true, ...(version ? { version } : {}), ...s, ...(s.signed_in ? {} : { hint }), ...(m.models?.length ? m : {}) };
}

/** `dirs`: the config folder per CLI from `worker_homes`, expanded. `only`: the vendors to probe (default all). `fs`: where to look for desktop apps. */
export async function probeWorkerClis(run: Runner, now: Date, home?: string, dirs: Partial<Record<WorkerProvider, string>> = {}, only?: readonly WorkerProvider[], fs?: AppFs): Promise<WorkerCliStatus[]> {
  return Promise.all(PROBES.filter((p) => !only || only.includes(p.provider)).map((p) => probeWorkerCli(run, p, now, home, dirs[p.provider], fs)));
}
