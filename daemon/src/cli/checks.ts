// What this Mac has: tools and sign-ins. Pure logic over a Runner, so tests use a fake.

import type { Runner } from "./runner.ts";

export type CheckStatus = "ok" | "missing" | "warn";

export interface CheckResult {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
  /** A failed required check stops setup. */
  required: boolean;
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

export async function checkBrew(runner: Runner): Promise<CheckResult> {
  const r = await present(runner, "brew", ["--version"]);
  return r.installed && r.code === 0
    ? { id: "brew", label: "Homebrew", required: false, status: "ok", detail: r.stdout.trim().split("\n")[0] ?? "" }
    : { id: "brew", label: "Homebrew", required: false, status: "missing", detail: "not installed", hint: "Install Homebrew from brew.sh" };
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
    return { id: "tailscale", label: "Tailscale", required: false, status: "missing", detail: "not installed", hint: "Run: brew install --cask tailscale" };
  }
  try {
    const state = (JSON.parse(r.stdout) as { BackendState?: string }).BackendState;
    if (state === "Running") return { id: "tailscale", label: "Tailscale", required: false, status: "ok", detail: "connected" };
    return { id: "tailscale", label: "Tailscale", required: false, status: "warn", detail: `state: ${state ?? "unknown"}`, hint: "Open Tailscale and sign in" };
  } catch {
    return { id: "tailscale", label: "Tailscale", required: false, status: "warn", detail: "installed, not signed in", hint: "Open Tailscale and sign in" };
  }
}

interface AgentCli {
  id: string;
  label: string;
  /** Command that exits 0 only when logged in. */
  login: string[];
  /** When set, login also needs this to accept stdout (for CLIs that exit 0 when signed out). */
  loginOk?: (stdout: string) => boolean;
  loginHint: string;
  installHint: string;
}

export const AGENT_CLIS: readonly AgentCli[] = [
  {
    id: "claude", label: "Claude Code", login: ["auth", "status"], loginHint: "Run: claude auth login",
    installHint: "Run: npm i -g @anthropic-ai/claude-code",
  },
  {
    id: "agy",
    label: "Antigravity",
    // `/usage` is a local command: no model call. It reports quota only when signed in.
    login: ["-p", "/usage", "--output-format", "json"],
    loginOk: agyUsageOk,
    loginHint: "Run: agy, and sign in",
    installHint: "Run: brew install --cask antigravity (the agy CLI comes with the app)",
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

export async function checkAgentCli(runner: Runner, cli: AgentCli): Promise<CheckResult> {
  const base = { id: cli.id, label: cli.label, required: false } as const;
  const v = await present(runner, cli.id, ["--version"]);
  if (!v.installed) return { ...base, status: "missing", detail: "not installed", hint: cli.installHint };
  const l = await runner.run(cli.id, cli.login, { timeoutMs: 20_000 });
  return l.code === 0 && (cli.loginOk?.(l.stdout) ?? true)
    ? { ...base, status: "ok", detail: "installed, logged in" }
    : { ...base, status: "warn", detail: "installed, not logged in", hint: cli.loginHint };
}

export async function runChecks(runner: Runner, nodeVersion?: string): Promise<CheckResult[]> {
  return [
    checkNode(nodeVersion),
    await checkBrew(runner),
    await checkGit(runner),
    await checkGh(runner),
    await checkTailscale(runner),
    ...(await Promise.all(AGENT_CLIS.map((c) => checkAgentCli(runner, c)))),
  ];
}

export function blockingFailures(results: readonly CheckResult[]): CheckResult[] {
  return results.filter((r) => r.required && r.status !== "ok");
}

/** One fix for a failed check: what to run, and whether it needs the terminal (sign-in flows). */
export interface Fix {
  id: string;
  label: string;
  cmd: string;
  args: string[];
  interactive: boolean;
}

/** Fixes for failed checks, in order. Claude and Antigravity sign-in is never run for the owner: the check prints the login command. `brew` is needed for the installs, so those are dropped without it. */
export function fixesFor(results: readonly CheckResult[]): Fix[] {
  const by = (id: string) => results.find((r) => r.id === id);
  const hasBrew = by("brew")?.status === "ok";
  const out: Fix[] = [];
  if (by("node")?.status === "missing" && hasBrew) out.push({ id: "install-node", label: "Install Node (brew install node)", cmd: "brew", args: ["install", "node"], interactive: false });
  if (by("gh")?.status === "missing" && hasBrew) out.push({ id: "install-gh", label: "Install GitHub CLI (brew install gh)", cmd: "brew", args: ["install", "gh"], interactive: false });
  if (by("gh")?.status === "warn") out.push({ id: "login-gh", label: "Sign in to GitHub (gh auth login)", cmd: "gh", args: ["auth", "login"], interactive: true });
  if (by("tailscale")?.status === "missing" && hasBrew) out.push({ id: "install-tailscale", label: "Install Tailscale (brew install --cask tailscale)", cmd: "brew", args: ["install", "--cask", "tailscale"], interactive: false });
  if (by("tailscale")?.status === "warn") out.push({ id: "open-tailscale", label: "Open Tailscale to sign in", cmd: "open", args: ["-a", "Tailscale"], interactive: false });
  if (by("claude")?.status === "missing") out.push({ id: "install-claude", label: "Install Claude Code (npm i -g @anthropic-ai/claude-code)", cmd: "npm", args: ["install", "-g", "@anthropic-ai/claude-code"], interactive: false });
  if (by("agy")?.status === "missing" && hasBrew) out.push({ id: "install-agy", label: "Install Antigravity (brew install --cask antigravity)", cmd: "brew", args: ["install", "--cask", "antigravity"], interactive: false });
  return out;
}
