// What each worker CLI on this Mac really is: installed or not, its version, whether it is signed in, how, and
// the plan the vendor reports. Read from the CLIs themselves, never assumed. Sent in the snapshot as `worker_clis`
// and again whenever a check changes something.

import { homedir } from "node:os";
import type { WorkerCliStatus, WorkerModel, WorkerProvider } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { AGY_INSTALL, agyUsageOk, CLAUDE_INSTALL } from "../cli/checks.ts";
import { readDesktopApp, resolveCli, type AppFs } from "./desktopApps.ts";
import { HOME_ENV } from "./workerHomes.ts";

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
  /** What to install when neither the CLI nor the desktop app is there: the CLI. */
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

export const PROBES: readonly Probe[] = [
  {
    provider: "claude-code", bin: "claude", hint: "Run claude auth login on the Mac",
    install: `Install the Claude Code CLI on the Mac: ${CLAUDE_INSTALL}`,
    appOnly: `The Claude app is installed, but no claude CLI was found. Install the CLI on the Mac: ${CLAUDE_INSTALL}`,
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
    provider: "antigravity", bin: "agy", hint: "Open agy on the Mac and sign in",
    install: `Install the Antigravity CLI on the Mac: ${AGY_INSTALL}`,
    appOnly: `The Antigravity app is installed, but no agy CLI was found. Install the CLI on the Mac: ${AGY_INSTALL}`,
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
];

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
