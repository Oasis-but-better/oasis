// Agents: Claude Code and Antigravity on this Mac: sign-in and version, the machine-wide agy host,
// the Claude host of each workspace, and the defaults new workspaces get.

import { Box, Text } from "ink";
import { agentInfo, useLoad } from "../data.ts";
import { runCommand, useServices } from "../services.ts";
import { Dim, Legend, Mark, Switch, Title, useKeys } from "../ui.tsx";
import { hostWord } from "./Workspaces.tsx";

export function Agents() {
  const svc = useServices();
  const load = useLoad(() => agentInfo(svc.ctx));
  const a = load.data;
  useKeys((input) => {
    if (input === "u") load.reload();
    if (a && (input === "c" || input === "g")) {
      const which = input === "c" ? "claude" : "agy";
      const on = !a.config.hosts[which];
      void runCommand(svc, `Default ${which === "claude" ? "Claude" : "Antigravity"} host ${on ? "on" : "off"}`, ["hosts", on ? "enable" : "disable", which]);
    }
  });
  if (!a) return (
    <Box flexDirection="column">
      <Title>Agents</Title>
      {load.error ? <Text color="red">{load.error}</Text> : <Dim>Checking the agents</Dim>}
    </Box>
  );
  return (
    <Box flexDirection="column">
      <Title>Agents</Title>
      {a.clis.map((c) => (
        <Box key={c.id} flexDirection="column">
          <Text>
            <Mark s={!c.installed ? "fail" : c.signedIn ? "ok" : "warn"} /> {c.label.padEnd(13)}
            {!c.installed ? "not installed" : c.signedIn ? "signed in" : "not signed in"}
            <Dim>{c.version ? `  ${c.version}` : ""}</Dim>
          </Text>
          {c.hint ? <Dim>{`     ${c.hint}`}</Dim> : null}
        </Box>
      ))}
      <Box marginTop={1} flexDirection="column">
        <Text bold>Antigravity host (one per Mac)</Text>
        <Text>{a.agyHost}</Text>
        <Text>
          <Dim>{"Default for new workspaces  "}</Dim>
          <Switch on={a.config.hosts.agy} />
        </Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Claude hosts (one per workspace)</Text>
        {a.workspaces.length === 0 ? <Dim>No workspaces.</Dim> : null}
        {a.workspaces.map((w) => {
          const h = hostWord(w.host_status?.claude, w.hosts?.claude);
          return (
            <Box key={w.id} flexDirection="column">
              <Text>
                {w.name.padEnd(20).slice(0, 20)}
                <Text {...(h.color ? { color: h.color } : {})} dimColor={h.dim === true}>{h.text}</Text>
              </Text>
              {w.host_status?.claude.url ? <Dim>{`  ${w.host_status.claude.url}`}</Dim> : null}
            </Box>
          );
        })}
        <Text>
          <Dim>{"Default for new workspaces  "}</Dim>
          <Switch on={a.config.hosts.claude} />
        </Text>
        <Dim>{a.source === "daemon" ? "Host state from the daemon." : "Host state read locally (daemon stopped)."} Switch a workspace's hosts on the Workspaces screen.</Dim>
      </Box>
      <Box marginTop={1}>
        <Legend keys={[["c", "Claude default"], ["g", "Antigravity default"], ["u", "refresh"]]} />
      </Box>
    </Box>
  );
}
