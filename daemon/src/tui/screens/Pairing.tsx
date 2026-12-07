// Pairing: the Tailscale link and its QR code for the iPhone app, and the paired devices (revoke one).

import { Box, Text } from "ink";
import { daemonRunning, portOf } from "../../cli/daemonctl.ts";
import { pairRevoke } from "../../cli/pair.ts";
import { tailnetStep } from "../../cli/tailnetStep.ts";
import { workspaceCommand } from "../../cli/wsStore.ts";
import { pairedDevices, useLoad } from "../data.ts";
import { runJob, useServices } from "../services.ts";
import { Dim, Legend, Rows, Title, useKeys, useScreenSize, useSelection } from "../ui.tsx";

export function Pairing() {
  const svc = useServices();
  const size = useScreenSize();
  const link = useLoad(() => tailnetStep(svc.ctx.runner, portOf(svc.ctx)));
  const devices = useLoad(async () => pairedDevices(svc.ctx));
  const rows = devices.data ?? [];
  const [at] = useSelection(rows.length);
  const t = link.data;
  useKeys((input) => {
    if (input === "u") (link.reload(), devices.reload());
    const d = rows[at];
    if (input === "x" && d)
      void runJob(svc, `Revoke ${d.device}`, async (ctx) => {
        if (!(await ctx.io.confirm(`Revoke ${d.device} (${d.id})? It must pair again to connect.`, false))) return (ctx.io.say("nothing revoked"), true);
        // The daemon owns the store while it runs: revoke through it, so it also drops that device's connections.
        if (daemonRunning(ctx)) {
          const r = await workspaceCommand(ctx, "device.revoke", { device: "oasis tui", token: d.id });
          ctx.io.say(r.ok ? `revoked ${d.id}` : (r.error ?? "device.revoke failed"));
          return r.ok;
        }
        const r = pairRevoke(ctx, d.id);
        ctx.io.say(r.message);
        return r.ok;
      });
  });
  return (
    <Box flexDirection="column">
      <Title>Pairing</Title>
      {!t ? <Dim>Asking Tailscale</Dim> : null}
      {t && !t.ok ? t.lines.map((l) => <Text key={l} color="yellow">{l}</Text>) : null}
      {t?.ok ? (
        <Box flexDirection="column">
          <Text>
            <Dim>{"Link  "}</Dim>
            {t.connectUrl}
          </Text>
          <Dim>Scan with the iPhone Camera, or open Oasis and add the host.</Dim>
          {t.qr ? (
            <Box flexDirection="column" marginTop={1}>
              {t.qr.map((l, i) => (
                <Text key={i}>{l}</Text>
              ))}
            </Box>
          ) : null}
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        <Text bold>Paired devices</Text>
        <Rows
          items={rows}
          at={at}
          height={Math.max(3, size.rows - 4)}
          empty="No paired devices."
          render={(d, sel) => (
            <Text bold={sel}>
              {d.device.padEnd(24).slice(0, 24)}
              <Dim>{`${d.id}  paired ${d.created_at}`}</Dim>
            </Text>
          )}
        />
      </Box>
      <Legend keys={[["x", "revoke"], ["u", "refresh"]]} />
    </Box>
  );
}
