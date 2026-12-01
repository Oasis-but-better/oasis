// Onboarding checks: what this Mac has. Pure logic over a Runner, so tests use a fake.

import type { WorkerProvider } from "../contract/index.ts";
import { findDesktopApp, resolveCli, type AppFs } from "../daemon/desktopApps.ts";
import type { Runner } from "./runner.ts";

export type CheckStatus = "ok" | "missing" | "warn" | "unknown";

export interface CheckResult {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
  /** A failed required check stops setup. */
  required: boolean;
  /** The vendor's desktop app is installed but its CLI is not: there is nothing to sign in to from here. */
  appOnly?: boolean;
  /** The CLI's full path when it is the one bundled in the desktop app (it is not on PATH). */
  bin?: string;
}

export const MIN_NODE_MAJOR = 25;

const TAILSCALE_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

export function checkNode(version: string = process.version): CheckResult {
  const major = Number(/^v?(\d+)/.exec(version)?.[1] ?? 0);
  const ok = major >= MIN_NODE_MAJOR;
  return {
    id: "node", label: "Node", required: true, status: ok ? "ok" : "missing", detail: version,
    ...(ok ? {} : { hint: `Node ${MIN_NODE_MAJOR} or newer is needed. Run: brew install node` }),
  };
}

async function present(runner: Runner, cmd: string, args: string[]) {
  const r = await runner.run(cmd, args, { timeoutMs: 15_000 });
  return { ...r, installed: !r.notFound };
}

export async function checkGit(runner: Runner): Promise<CheckResult> {
  const r = await present(runner, "git", ["--version"]);
  return r.installed && r.code === 0
    ? { id: "git", label: "git", required: true, status: "ok", detail: r.stdout.trim() }
    : { id: "git", label: "git", required: true, status: "missing", detail: "not found", hint: "Run: xcode-select --install" };
}

export async function checkGh(runner: Runner): Promise<CheckResult> {
  const v = await present(runner, "gh", ["--version"]);
  if (!v.installed) return { id: "gh", label: "gh", required: false, status: "missing", detail: "not installed", hint: "Run: brew install gh" };
  const a = await runner.run("gh", ["auth", "status"], { timeoutMs: 15_000 });
  return a.code === 0
    ? { id: "gh", label: "gh", required: false, status: "ok", detail: "logged in" }
    : { id: "gh", label: "gh", required: false, status: "warn", detail: "installed, not logged in", hint: "Run: gh auth login" };
}

export async function checkTailscale(runner: Runner): Promise<CheckResult> {
  let r = await present(runner, "tailscale", ["status", "--json"]);
  if (!r.installed) r = await present(runner, TAILSCALE_APP, ["status", "--json"]);
  if (!r.installed) {
    return { id: "tailscale", label: "Tailscale", required: false, status: "missing", detail: "not installed", hint: "Install Tailscale from tailscale.com and sign in" };
  }
  try {
    const state = (JSON.parse(r.stdout) as { BackendState?: string }).BackendState;
    if (state === "Running") return { id: "tailscale", label: "Tailscale", required: false, status: "ok", detail: "connected" };
    return { id: "tailscale", label: "Tailscale", required: false, status: "warn", detail: `state: ${state ?? "unknown"}`, hint: "Open Tailscale and sign in" };
  } catch {
    return { id: "tailscale", label: "Tailscale", required: false, status: "warn", detail: "installed, not signed in", hint: "Open Tailscale and sign in" };
  }
}

interface WorkerCli {
  id: string;
  provider: WorkerProvider;
  label: string;
  version: string[];
  /** Command that exits 0 only when logged in. Null when the CLI has no known login check. */
  login: string[] | null;
  /** When set, login also needs this to accept stdout (for CLIs that exit 0 when signed out). */
  loginOk?: (stdout: string) => boolean;
  loginHint: string;
  /** What to install when neither the desktop app nor the CLI is there: the app first, then the CLI. */
  installHint: string;
  /** What to say when the desktop app is installed but no CLI was found. */
  appOnlyHint: string;
}

export const WORKER_CLIS: readonly WorkerCli[] = [
  {
    id: "claude", provider: "claude-code", label: "Claude Code", version: ["--version"], login: ["auth", "status"], loginHint: "Run: claude auth login",
    installHint: "Install the Claude app from claude.ai/download, or the CLI: npm i -g @anthropic-ai/claude-code",
    appOnlyHint: "Claude app found, no claude CLI. Install it: npm i -g @anthropic-ai/claude-code",
  },
  {
    id: "agy",
    provider: "antigravity",
    label: "Antigravity",
    version: ["--version"],
    // `/usage` is a local command: no model call. It reports quota only when signed in.
    login: ["-p", "/usage", "--output-format", "json"],
    loginOk: agyUsageOk,
    loginHint: "Run: agy, and sign in",
    installHint: "Install the Antigravity app from antigravity.google. Oasis also needs the agy CLI",
    appOnlyHint: "Antigravity app found, no agy CLI. Oasis needs agy for sign-in and usage",
  },
  {
    id: "codex", provider: "codex", label: "Codex", version: ["--version"], login: ["login", "status"], loginHint: "Run: codex login",
    installHint: "Install the ChatGPT app (it includes Codex), or the CLI: npm i -g @openai/codex",
    appOnlyHint: "ChatGPT app found, no codex CLI. Install it: npm i -g @openai/codex",
  },
];

export function agyUsageOk(stdout: string): boolean {
  try {
    const j = JSON.parse(stdout) as { status?: string; response?: string };
    return j.status === "SUCCESS" && /Limit Remaining/i.test(j.response ?? "");
  } catch {
    return false;
  }
}

/** The CLI on PATH, else the one in the vendor's desktop app. `apps`: where to look for apps (the real disk by default). */
export async function checkWorkerCli(runner: Runner, cli: WorkerCli, apps: { fs?: AppFs; home?: string } = {}): Promise<CheckResult> {
  const base = { id: cli.id, label: cli.label, required: false } as const;
  const found = await resolveCli(runner, cli.provider, cli.id, apps.fs, apps.home);
  if (found.version.notFound) {
    const app = findDesktopApp(cli.provider, apps.fs, apps.home);
    return app
      ? { ...base, status: "warn", detail: `${app.name} app installed, no ${cli.id} CLI`, hint: cli.appOnlyHint, appOnly: true }
      : { ...base, status: "missing", detail: "not installed", hint: cli.installHint };
  }
  if (cli.login === null) {
    return { ...base, status: "unknown", detail: `${found.version.stdout.trim().split("\n")[0] ?? ""} (login not checkable)`.trim(), hint: cli.loginHint };
  }
  const l = await runner.run(found.bin, cli.login, { timeoutMs: 20_000 });
  return l.code === 0 && (cli.loginOk?.(l.stdout) ?? true)
    ? { ...base, status: "ok", detail: "installed, logged in" }
    : {
        ...base, status: "warn", detail: "installed, not logged in",
        // The bundled CLI is not on PATH: name it by its full path.
        ...(found.bin === cli.id ? { hint: cli.loginHint } : { hint: cli.loginHint.replace(`Run: ${cli.id}`, () => `Run: "${found.bin}"`), bin: found.bin }),
      };
}

export async function checkDocker(runner: Runner): Promise<CheckResult> {
  const r = await present(runner, "docker", ["info"]);
  if (!r.installed) return { id: "docker", label: "Docker", required: false, status: "missing", detail: "not installed (optional)" };
  return r.code === 0
    ? { id: "docker", label: "Docker", required: false, status: "ok", detail: "running" }
    : { id: "docker", label: "Docker", required: false, status: "warn", detail: "installed, not running (optional)" };
}

export async function checkXcode(runner: Runner): Promise<CheckResult> {
  const r = await present(runner, "xcodebuild", ["-version"]);
  if (!r.installed || r.code !== 0) {
    return { id: "xcode", label: "Xcode", required: false, status: "warn", detail: "not installed (optional, for iOS work)", hint: "Install Xcode from the App Store" };
  }
  const ver = /\d+\.\d+(\.\d+)?/.exec(r.stdout)?.[0];
  return { id: "xcode", label: "Xcode", required: false, status: "ok", detail: ver ? `Xcode ${ver}` : "installed" };
}

export async function runChecks(runner: Runner, nodeVersion?: string, apps?: { fs?: AppFs; home?: string }): Promise<CheckResult[]> {
  return [
    checkNode(nodeVersion),
    await checkGit(runner),
    await checkGh(runner),
    await checkXcode(runner),
    await checkTailscale(runner),
    ...(await Promise.all(WORKER_CLIS.map((c) => checkWorkerCli(runner, c, apps)))),
    await checkDocker(runner),
  ];
}

export function blockingFailures(results: readonly CheckResult[]): CheckResult[] {
  return results.filter((r) => r.required && r.status !== "ok");
}
