// What each worker CLI on this Mac really is: installed or not, its version, whether it is signed in, how, and
// the plan the vendor reports. Read from the CLIs themselves, never assumed. Sent in the snapshot as `worker_clis`
// and again whenever a check changes something. Secrets never leave this file: tokens are decoded for their plan
// claim only.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkerCliStatus, WorkerModel, WorkerProvider } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { agyUsageOk } from "../cli/checks.ts";

interface Probe {
  provider: WorkerProvider;
  bin: string;
  hint: string;
  /** Reads sign-in and plan; runs only when the CLI is installed. */
  signIn(run: Runner, home: string): Promise<Pick<WorkerCliStatus, "signed_in" | "account" | "plan">>;
  /** The models the CLI can run on. Read from the CLI or its own files; never invented. */
  models(run: Runner, home: string): Promise<Pick<WorkerCliStatus, "models" | "current_model">>;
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
    async signIn(run) {
      const r = await run.run("claude", ["auth", "status"], { timeoutMs: 20_000 });
      try {
        const j = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
        if (!j.loggedIn) return { signed_in: false };
        const plan = j.subscriptionType ? title(j.subscriptionType) : undefined;
        return { signed_in: true, account: j.authMethod === "claude.ai" ? "Claude account" : "API key", ...(plan ? { plan } : {}) };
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
    async signIn(run, home) {
      const r = await run.run("codex", ["login", "status"], { timeoutMs: 20_000 });
      const text = `${r.stdout}\n${r.stderr}`;
      if (r.code !== 0 || !/logged in/i.test(text)) return { signed_in: false };
      if (!/chatgpt/i.test(text)) return { signed_in: true, account: "API key" };
      // The ChatGPT plan is a claim in the stored id token.
      let plan: string | undefined;
      try {
        const auth = JSON.parse(await readFile(join(home, ".codex", "auth.json"), "utf8")) as { tokens?: { id_token?: string } };
        const claims = auth.tokens?.id_token ? jwtClaims(auth.tokens.id_token) : undefined;
        const p = (claims?.["https://api.openai.com/auth"] as { chatgpt_plan_type?: string } | undefined)?.chatgpt_plan_type;
        if (p) plan = title(p);
      } catch {
        // no readable auth file: signed in, plan unknown
      }
      return { signed_in: true, account: "ChatGPT account", ...(plan ? { plan } : {}) };
    },
    async models(_run, home) {
      const read = (f: string) => readFile(join(home, ".codex", f), "utf8").catch(() => "");
      const current = codexConfigModel(await read("config.toml"));
      const models = codexCachedModels(await read("models_cache.json"));
      if (current && !models.some((m) => m.id === current)) models.unshift({ id: current, name: current });
      return { models, ...(current ? { current_model: current } : {}) };
    },
  },
  {
    provider: "antigravity", bin: "agy", hint: "Open agy on the Mac and sign in",
    async signIn(run) {
      // `/usage` runs no model; it reports quota only when signed in. The CLI does not report a tier.
      const r = await run.run("agy", ["-p", "/usage", "--output-format", "json"], { timeoutMs: 40_000 });
      return r.code === 0 && agyUsageOk(r.stdout) ? { signed_in: true, account: "Google account" } : { signed_in: false };
    },
    async models(run) {
      const r = await run.run("agy", ["models"], { timeoutMs: 40_000 });
      return { models: r.code === 0 ? parseAgyModels(r.stdout) : [] };
    },
  },
];

export async function probeWorkerCli(run: Runner, p: Probe, now: Date, home = homedir()): Promise<WorkerCliStatus> {
  const v = await run.run(p.bin, ["--version"], { timeoutMs: 15_000 });
  const base = { provider: p.provider, checked_at: now.toISOString() };
  if (v.notFound || v.code !== 0) return { ...base, installed: false, signed_in: false, hint: `Install ${p.bin} on the Mac` };
  const version = /\d+\.\d+(\.\d+)?/.exec(v.stdout)?.[0];
  const s = await p.signIn(run, home);
  const m = await p.models(run, home).catch(() => ({}) as Awaited<ReturnType<Probe["models"]>>);
  return { ...base, installed: true, ...(version ? { version } : {}), ...s, ...(s.signed_in ? {} : { hint: p.hint }), ...(m.models?.length ? m : {}) };
}

export async function probeWorkerClis(run: Runner, now: Date, home?: string): Promise<WorkerCliStatus[]> {
  return Promise.all(PROBES.map((p) => probeWorkerCli(run, p, now, home)));
}
