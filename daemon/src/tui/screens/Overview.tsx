// Overview: the daemon, Tailscale, paired devices, and the doctor checks as a live list with the fix for each.

import { Box, Text } from "ink";
import { gatherFindings, type Finding } from "../../cli/doctor.ts";
import { daemonInfo, useLoad } from "../data.ts";
import { runCommand, useServices } from "../services.ts";
import { ActionList, Dim, Legend, Mark, Title, useKeys, type Action } from "../ui.tsx";

const row = (label: string) => <Text dimColor>{label.padEnd(12)}</Text>;

export function Overview() {
  const svc = useServices();
  const info = useLoad(() => daemonInfo(svc.ctx));
  const doctor = useLoad(() => gatherFindings(svc.ctx));
  const d = info.data;
  const start = () => void runCommand(svc, "Start the daemon", ["start"]);
  const stop = () => void runCommand(svc, "Stop the daemon", ["stop"]);
  const restart = () => void runCommand(svc, "Restart the daemon", ["restart"]);
  const autostart = () => d && void runCommand(svc, d.autostart ? "Autostart off" : "Autostart on", ["autostart", d.autostart ? "off" : "on"]);
  const actions: Action[] = [
    { label: "Start daemon", run: start },
    { label: "Stop daemon", run: stop },
    { label: "Restart", run: restart },
    { label: d?.autostart ? "Autostart off" : "Autostart on", run: autostart },
    { label: "Run doctor again", run: doctor.reload },
  ];
  useKeys((input) => {
    if (input === "s") start();
    if (input === "x") stop();
    if (input === "r") restart();
    if (input === "a") autostart();
    if (input === "d") doctor.reload();
  });
  return (
    <Box flexDirection="column">
      <Title>Overview</Title>
      {d ? (
        <Box flexDirection="column">
          <Text>
            {row("Daemon")}
            {d.running ? <Text color="green">running</Text> : <Text>stopped</Text>}
            <Dim>{d.running ? `  pid ${d.pid}  port ${d.port}` : `  port ${d.port}`}</Dim>
          </Text>
          <Text>
            {row("Version")}
            {d.version}
            <Dim>{d.build ? `  build ${d.build}, slot ${d.slot ?? "-"}` : ""}</Dim>
          </Text>
          <Text>
            {row("Autostart")}
            {d.autostart ? "on" : "off"}
          </Text>
          <Text>
            {row("Tailscale")}
            <Mark s={d.tailscale.status === "ok" ? "ok" : d.tailscale.status === "warn" ? "warn" : "fail"} /> {d.tailscale.detail}
          </Text>
          <Text>
            {row("Paired")}
            {d.paired} device{d.paired === 1 ? "" : "s"}
          </Text>
        </Box>
      ) : (
        <Dim>Reading the daemon state</Dim>
      )}
      <Box marginTop={1} flexDirection="column">
        <ActionList actions={actions} />
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Doctor{doctor.loading ? <Dim>  checking</Dim> : null}</Text>
        {doctor.data ? doctor.data.map((f, i) => <FindingRow key={i} f={f} />) : null}
        {doctor.data && !doctor.loading ? <DoctorTotal findings={doctor.data} /> : null}
        {doctor.error ? <Text color="red">{doctor.error}</Text> : null}
      </Box>
      <Legend keys={[["s", "start"], ["x", "stop"], ["r", "restart"], ["a", d?.autostart ? "autostart off" : "autostart on"], ["d", "run doctor again"]]} />
    </Box>
  );
}

function FindingRow({ f }: { f: Finding }) {
  return (
    <Box flexDirection="column">
      <Text>
        <Mark s={f.status} /> {f.label.padEnd(14)} {f.detail}
      </Text>
      {f.hint && f.status !== "ok" ? <Dim>{`     ${f.hint}`}</Dim> : null}
    </Box>
  );
}

function DoctorTotal({ findings }: { findings: Finding[] }) {
  const bad = findings.filter((f) => f.status === "fail").length;
  return bad > 0 ? <Text color="red">{bad} problem{bad === 1 ? "" : "s"}</Text> : <Text color="green">All good</Text>;
}
