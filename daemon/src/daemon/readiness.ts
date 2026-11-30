// Readiness checks for a Mac managed by Oasis: tools, CLI sign-ins, power settings, Tailscale, skills, autostart.

import type { ReadinessCheck, ToolStatus, WorkerCliStatus, WorkerProvider } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { createTailnet } from "../server/tailnet.ts";
import { SKILLS_SETUP_HINT } from "../skills/skills.ts";

export const HINT_SLEEP = "sudo pmset -a sleep 0";
export const HINT_AUTORESTART = "sudo pmset -a autorestart 1";
export const HINT_AUTOSTART = "Run: oasis autostart on";

export interface ReadinessDeps {
  runner: Runner;
  awakeHeld: () => boolean;
  autostart: () => boolean;
  skillsReady?: () => boolean;
  setup?: () => ReadinessCheck[];
}

const VENDOR_SETUP: Partial<Record<WorkerProvider, { title: string; app: string; install: string; appOnly: string; signIn: string }>> = {
  "claude-code": {
    title: "Claude Code", app: "Claude app",
    install: "Install the Claude app from claude.ai/download, or the CLI: npm i -g @anthropic-ai/claude-code",
    appOnly: "Install the claude CLI: npm i -g @anthropic-ai/claude-code",
    signIn: "Run: claude auth login",
  },
  antigravity: {
    title: "Antigravity", app: "Antigravity app",
    install: "Install the Antigravity app from antigravity.google, and the agy CLI",
    appOnly: "Install the agy CLI. Oasis needs it for sign-in and usage",
    signIn: "Run agy on the Mac and sign in",
  },
  codex: {
    title: "Codex", app: "ChatGPT app",
    install: "Install the ChatGPT app (it includes Codex), or the CLI: npm i -g @openai/codex",
    appOnly: "Install the codex CLI: npm i -g @openai/codex",
    signIn: "Run: codex login",
  },
};

export function setupChecks(i: {
  tools: readonly ToolStatus[];
  clis: readonly WorkerCliStatus[];
  githubLogin?: string;
  vendors: readonly WorkerProvider[];
}): ReadinessCheck[] {
  const out: ReadinessCheck[] = [];
  const tool = (n: ToolStatus["name"]) => i.tools.find((t) => t.name === n);
  if (i.tools.length) {
    const gh = tool("gh");
    out.push(!gh?.installed
      ? { id: "github", title: "GitHub", status: "fail", detail: "GitHub CLI is not installed", hint: "Run: brew install gh" }
      : i.githubLogin
        ? { id: "github", title: "GitHub", status: "ok", detail: `Signed in as ${i.githubLogin}` }
        : { id: "github", title: "GitHub", status: "fail", detail: "GitHub CLI is not signed in", hint: "Run: gh auth login" });
    const x = tool("xcodebuild");
    out.push(!x?.installed
      ? { id: "xcode", title: "Xcode", status: "warn", detail: "Not installed (needed for iOS work)", hint: "Install Xcode from the App Store, then run: sudo xcode-select -s /Applications/Xcode.app" }
      : (x.simulators ?? 0) === 0
        ? { id: "xcode", title: "Xcode", status: "warn", detail: `Xcode ${x.version ?? ""}, no iOS simulator`.replace("  ", " "), hint: "Open Xcode, Settings, Components, and add an iOS simulator" }
        : { id: "xcode", title: "Xcode", status: "ok", detail: `Xcode ${x.version ?? ""} · ${x.simulators} simulators`.replace("  ", " ") });
  }
  for (const p of i.vendors) {
    const v = VENDOR_SETUP[p];
    const c = i.clis.find((x) => x.provider === p);
    if (!v || !c) continue;
    const who = c.email ?? c.account;
    out.push(!c.installed
      ? c.app
        ? { id: p, title: v.title, status: "warn", detail: `${v.app} installed, no CLI`, hint: v.appOnly }
        : { id: p, title: v.title, status: "warn", detail: "Not installed", hint: v.install }
      : c.signed_in
        ? { id: p, title: v.title, status: "ok", detail: [`Signed in${who ? ` as ${who}` : ""}`, c.plan].filter(Boolean).join(" · ") }
        : { id: p, title: v.title, status: "fail", detail: "Installed, not signed in", hint: c.hint ?? v.signIn });
  }
  return out;
}

export function pmsetValue(text: string, key: string): number | undefined {
  const m = new RegExp(`^\\s*${key}\\s+(\\d+)`, "m").exec(text);
  return m ? Number(m[1]) : undefined;
}

type Power = { sleep?: number; autorestart?: number } | undefined;

async function readPower(runner: Runner): Promise<Power> {
  const r = await runner.run("pmset", ["-g"], { timeoutMs: 5_000 });
  if (r.code !== 0) return undefined;
  return { sleep: pmsetValue(r.stdout, "sleep"), autorestart: pmsetValue(r.stdout, "autorestart") };
}

export function sleepCheck(power: Power, held: boolean): ReadinessCheck {
  const title = "Sleep";
  if (held) return { id: "sleep", title, status: "ok", detail: "Oasis holds the Mac awake" };
  if (power?.sleep === 0) return { id: "sleep", title, status: "ok", detail: "Never sleeps" };
  if (!power || power.sleep === undefined) return { id: "sleep", title, status: "warn", detail: "Power settings not readable", hint: HINT_SLEEP };
  return { id: "sleep", title, status: "warn", detail: `Sleeps after ${power.sleep} min idle`, hint: `${HINT_SLEEP}, or set Keep awake to Always` };
}

export function autorestartCheck(power: Power): ReadinessCheck {
  const title = "Restart after power loss";
  if (power?.autorestart === 1) return { id: "autorestart", title, status: "ok", detail: "On" };
  if (!power) return { id: "autorestart", title, status: "warn", detail: "Power settings not readable", hint: HINT_AUTORESTART };
  if (power.autorestart === undefined) return { id: "autorestart", title, status: "ok", detail: "Not offered on this Mac (laptop)" };
  return { id: "autorestart", title, status: "warn", detail: "Off: stays down after a power cut", hint: HINT_AUTORESTART };
}

export async function runReadiness(d: ReadinessDeps): Promise<ReadinessCheck[]> {
  const [power, self] = await Promise.all([
    readPower(d.runner),
    createTailnet({ runner: d.runner }).selfInfo().catch(() => null),
  ]);
  const tailscale: ReadinessCheck = self?.running
    ? { id: "tailscale", title: "Tailscale", status: "ok", detail: `Signed in as ${self.shortName}` }
    : { id: "tailscale", title: "Tailscale", status: "fail", detail: self ? "Not running" : "Not installed or not signed in", hint: "Open Tailscale and sign in" };
  const autostart: ReadinessCheck = d.autostart()
    ? { id: "autostart", title: "Autostart", status: "ok", detail: "LaunchAgent installed" }
    : { id: "autostart", title: "Autostart", status: "warn", detail: "Not set", hint: HINT_AUTOSTART };
  const skills: ReadinessCheck[] = d.skillsReady
    ? [d.skillsReady()
      ? { id: "skills", title: "Agent-Kit skills", status: "ok", detail: "~/.agents/skills ready" }
      : { id: "skills", title: "Agent-Kit skills", status: "warn", detail: "~/.agents/skills not installed", hint: SKILLS_SETUP_HINT }]
    : [];
  return [...(d.setup?.() ?? []), sleepCheck(power, d.awakeHeld()), autorestartCheck(power), tailscale, ...skills, autostart];
}

export async function powerWarnings(runner: Runner): Promise<ReadinessCheck[]> {
  const power = await readPower(runner);
  return [sleepCheck(power, false), autorestartCheck(power)].filter((c) => c.status !== "ok");
}
