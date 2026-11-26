// Readiness checks for a Mac that runs the daemon 24/7. Read-only and cheap: `pmset -g`, Tailscale status, one Keychain lookup.
// Every check has an id, a title, a status, a detail and a hint. Nothing here returns or prints a secret.

import type { ReadinessCheck, ToolStatus, WorkerCliStatus, WorkerProvider } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { createTailnet } from "../server/tailnet.ts";
import { SKILLS_SETUP_HINT } from "../skills/skills.ts";

export const HINT_SLEEP = "sudo pmset -a sleep 0";
export const HINT_AUTORESTART = "sudo pmset -a autorestart 1";
export const HINT_AUTOSTART = "Run: oasis autostart on";

export interface ReadinessDeps {
  runner: Runner;
  /** The keep-awake assertion is held right now. */
  awakeHeld: () => boolean;
  /**
   * Whether the lead can run. An API provider: its key is in the Keychain (never the value). A vendor lead
   * (`vendor` set): that CLI is installed and signed in on this Mac, since it uses the CLI's own sign-in.
   */
  leadCredential: () => Promise<{ provider: string; present: boolean; vendor?: string }>;
  /** The LaunchAgent that starts the daemon is installed. */
  autostart: () => boolean;
  /** How the vault is protected: "helper", "keychain-fallback" or "memory". Omitted: no vault check. */
  vaultProtection?: () => string;
  /** `~/.agents/skills` has the playbooks and the lead's rules (agent-kit). Omitted: no skills check. */
  skillsReady?: () => boolean;
  /** Omit the lead's credential check (agents off: no lead runs). */
  noLead?: boolean;
  /** The setup guide's checks (`setupChecks`), listed first. */
  setup?: () => ReadinessCheck[];
}

const VENDOR_SETUP: Partial<Record<WorkerProvider, { title: string; install: string; signIn: string }>> = {
  "claude-code": { title: "Claude Code", install: "Run: npm i -g @anthropic-ai/claude-code", signIn: "Run: claude auth login" },
  antigravity: { title: "Antigravity", install: "Install Antigravity from antigravity.google", signIn: "Run agy on the Mac and sign in" },
};

/**
 * The setup guide (daemon/README.md, "Machine manager"): what a Mac needs before Oasis can manage it, each with the
 * step that fixes it. Read from the same probes as `tools`, `worker_clis` and `github_login`; nothing is assumed.
 */
export function setupChecks(i: { tools: readonly ToolStatus[]; clis: readonly WorkerCliStatus[]; githubLogin?: string; vendors: readonly WorkerProvider[] }): ReadinessCheck[] {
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
      ? { id: p, title: v.title, status: "warn", detail: "Not installed", hint: v.install }
      : c.signed_in
        ? { id: p, title: v.title, status: "ok", detail: [`Signed in${who ? ` as ${who}` : ""}`, c.plan].filter(Boolean).join(" · ") }
        : { id: p, title: v.title, status: "fail", detail: "Installed, not signed in", hint: v.signIn });
  }
  return out;
}

export const HINT_VAULT = "Run: oasis setup (needs an Apple Development signing identity in Xcode)";

export function vaultCheck(protection: string): ReadinessCheck {
  const title = "Vault";
  if (protection === "helper") return { id: "vault", title, status: "ok", detail: "Locked by oasis-vault" };
  if (protection === "keychain-fallback") return { id: "vault", title, status: "warn", detail: "Keychain fallback: no signing identity", hint: HINT_VAULT };
  return { id: "vault", title, status: "warn", detail: "Not persisted: the vault file could not be opened", hint: HINT_VAULT };
}

/** One value from `pmset -g` output (`sleep 0`, `autorestart 1`). The word must stand alone: `displaysleep` is another key. */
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
  // Laptops have no `autorestart` key: the battery carries them through a short cut, and the setting does not exist.
  if (power.autorestart === undefined) return { id: "autorestart", title, status: "ok", detail: "Not offered on this Mac (laptop)" };
  return { id: "autorestart", title, status: "warn", detail: "Off: stays down after a power cut", hint: HINT_AUTORESTART };
}

export async function runReadiness(d: ReadinessDeps): Promise<ReadinessCheck[]> {
  const [power, self, lead] = await Promise.all([
    readPower(d.runner),
    createTailnet({ runner: d.runner }).selfInfo().catch(() => null),
    d.leadCredential().catch((): { provider: string; present: boolean; vendor?: string } => ({ provider: "the lead", present: false })),
  ]);
  const tailscale: ReadinessCheck = self?.running
    ? { id: "tailscale", title: "Tailscale", status: "ok", detail: `Signed in as ${self.shortName}` }
    : { id: "tailscale", title: "Tailscale", status: "fail", detail: self ? "Not running" : "Not installed or not signed in", hint: "Open Tailscale and sign in" };
  const keychain: ReadinessCheck = lead.vendor
    ? lead.present
      ? { id: "keychain", title: "Workspace agent", status: "ok", detail: `${lead.vendor} signed in on this Mac` }
      : { id: "keychain", title: "Workspace agent", status: "fail", detail: `${lead.vendor} is not installed or not signed in`, hint: `Sign in to ${lead.vendor} on the Mac` }
    : lead.present
      ? { id: "keychain", title: "Workspace agent", status: "ok", detail: `${lead.provider} API key in the Keychain` }
      : { id: "keychain", title: "Workspace agent", status: "fail", detail: `No ${lead.provider} API key`, hint: "Run: oasis setup" };
  const autostart: ReadinessCheck = d.autostart()
    ? { id: "autostart", title: "Autostart", status: "ok", detail: "LaunchAgent installed" }
    : { id: "autostart", title: "Autostart", status: "warn", detail: "Not set", hint: HINT_AUTOSTART };
  const skills: ReadinessCheck[] = d.skillsReady
    ? [d.skillsReady()
      ? { id: "skills", title: "Skills", status: "ok", detail: "~/.agents/skills has the playbooks" }
      : { id: "skills", title: "Skills", status: "fail", detail: "~/.agents/skills lacks the playbooks", hint: SKILLS_SETUP_HINT }]
    : [];
  return [...(d.setup?.() ?? []), sleepCheck(power, d.awakeHeld()), autorestartCheck(power), tailscale, ...(d.noLead ? [] : [keychain]), ...(d.vaultProtection ? [vaultCheck(d.vaultProtection())] : []), ...skills, autostart];
}

/** Power checks only, for `oasis setup` before the daemon runs. Returns the warnings with their hints. */
export async function powerWarnings(runner: Runner): Promise<ReadinessCheck[]> {
  const power = await readPower(runner);
  return [sleepCheck(power, false), autorestartCheck(power)].filter((c) => c.status !== "ok");
}
