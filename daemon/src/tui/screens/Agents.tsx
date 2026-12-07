// Agents: Claude Code and Antigravity on this Mac: sign-in and version, the machine-wide agy host,
// the Claude host of each workspace, and the defaults new workspaces get.

import { Box, Text } from "ink";
import { agentInfo, useLoad } from "../data.ts";
import { runCommand, useServices } from "../services.ts";
import { ActionList, Dim, Legend, Mark, Switch, Title, useKeys, type Action } from "../ui.tsx";
import { hostWord } from "./Workspaces.tsx";

export function Agents() {
  const svc = useServices();
  const load = useLoad(() => agentInfo(svc.ctx));
  const a = load.data;
  const toggle = (which: "claude" | "agy") => {
    if (!a) return;
    const on = !a.config.hosts[which];
    void runCommand(svc, `Default ${which === "claude" ? "Claude" : "Antigravity"} host ${on ? "on" : "off"}`, ["hosts", on ? "enable" : "disable", which]);
  };
  const actions: Action[] = [
    { label: `Claude default host ${a?.config.hosts.claude ? "off" : "on"}`, run: () => toggle("claude") },
    { label: `Antigravity default host ${a?.config.hosts.agy ? "off" : "on"}`, run: () => toggle("agy") },
    { label: "Refresh", run: load.reload },
  ];
  useKeys((input) => {
    if (input === "u") load.reload();
    if (input === "c") toggle("claude");
    if (input === "g") toggle("agy");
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
        <ActionList actions={actions} />
      </Box>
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
                {w.name.padEnd(16).slice(0, 15).padEnd(16)}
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
      <Legend keys={[["c", "Claude default"], ["g", "Antigravity default"], ["u", "refresh"]]} />
    </Box>
  );
}
