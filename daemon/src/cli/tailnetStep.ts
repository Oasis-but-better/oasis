// Setup step "Tailscale": the phone reaches this Mac over the tailnet, so Tailscale must be installed and signed in.
// Shared by the plain CLI onboarding and the terminal UI setup.

import { createTailnet } from "../server/tailnet.ts";
import { checkTailscale } from "./checks.ts";
import type { Runner } from "./runner.ts";

export interface TailnetStepResult {
  ok: boolean;
  /** This Mac's short MagicDNS name, when Tailscale runs. */
  shortName?: string;
  /** What to tell the user. */
  lines: string[];
}

export async function tailnetStep(runner: Runner): Promise<TailnetStepResult> {
  const check = await checkTailscale(runner);
  if (check.status === "missing") {
    return { ok: false, lines: ["Tailscale is not installed. Install it from tailscale.com/download, then sign in."] };
  }
  const self = check.status === "ok" ? await createTailnet({ runner }).selfInfo() : null;
  if (!self?.running) return { ok: false, lines: ["Tailscale is not running. Open Tailscale and sign in."] };
  return {
    ok: true,
    shortName: self.shortName,
    lines: [
      `This Mac on your tailnet: ${self.shortName}.`,
      `On your iPhone: install Oasis, turn Tailscale on with the same account, and enter ${self.shortName}.`,
      "Other Macs that run Oasis join on their own.",
    ],
  };
}
