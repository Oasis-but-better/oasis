// Setup step "Tailscale": the phone reaches this Mac over the tailnet, generating `oasis://connect?host=<dns>`.

import { createTailnet } from "../server/tailnet.ts";
import { checkTailscale } from "./checks.ts";
import { renderQrLines } from "./qr.ts";
import type { Runner } from "./runner.ts";

export interface TailnetStepResult {
  ok: boolean;
  shortName?: string;
  dnsName?: string;
  connectUrl?: string;
  qr?: string[];
  lines: string[];
}

export async function tailnetStep(runner: Runner): Promise<TailnetStepResult> {
  const check = await checkTailscale(runner);
  if (check.status === "missing") {
    return { ok: false, lines: ["Tailscale is not installed. Install it from tailscale.com/download, then sign in."] };
  }
  const self = check.status === "ok" ? await createTailnet({ runner }).selfInfo() : null;
  if (!self?.running) return { ok: false, lines: ["Tailscale is not running. Open Tailscale and sign in."] };
  const dnsName = self.dnsName.replace(/\.$/, "") || self.shortName;
  const connectUrl = `oasis://connect?host=${encodeURIComponent(dnsName)}`;
  let qr: string[] | undefined;
  try {
    qr = renderQrLines(connectUrl);
  } catch {
    qr = undefined;
  }
  return {
    ok: true,
    shortName: self.shortName,
    dnsName,
    connectUrl,
    ...(qr ? { qr } : {}),
    lines: [
      `This Mac on your tailnet: ${dnsName}`,
      `Deep link: ${connectUrl}`,
      "Scan the QR code below with your iPhone Camera or open Oasis and add the host above.",
      "Once connected, online Macs on your tailnet appear automatically.",
    ],
  };
}
