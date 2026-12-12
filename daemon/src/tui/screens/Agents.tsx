// Agents: Claude Code and Antigravity on this Mac: sign-in and version, machine-level serving switches,
// and live host status across active workspaces.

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
    const on = !a.serving[which];
    void runCommand(svc, `Serve ${which === "claude" ? "Claude Code" : "Antigravity"} ${on ? "on" : "off"}`, ["hosts", on ? "enable" : "disable", which]);
  };
  const actions: Action[] = [
    { label: `Serve Claude Code ${a?.serving.claude ? "off" : "on"}`, run: () => toggle("claude") },
    { label: `Serve Antigravity ${a?.serving.agy ? "off" : "on"}`, run: () => toggle("agy") },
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
        <Text bold>Remote-control serving (this Mac)</Text>
        <Text>
          {"Serve Claude Code  "}
          <Switch on={a.serving.claude} />
          <Dim>{a.serving.claude ? `  ${a.machineHostStatus.claude.running}/${a.machineHostStatus.claude.total} running` : ""}</Dim>
        </Text>
        <Text>
          {"Serve Antigravity  "}
          <Switch on={a.serving.agy} />
          <Dim>{`  ${a.agyHost}`}</Dim>
        </Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Claude hosts (active workspaces)</Text>
        {a.workspaces.length === 0 ? <Dim>No active workspaces.</Dim> : null}
        {a.workspaces.map((w) => {
          const h = hostWord(w.host_status?.claude, w.host_status?.claude.on);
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
        <Dim>{a.source === "daemon" ? "Host state from the daemon." : "Host state read locally (daemon stopped)."} Open a session on the Workspaces screen.</Dim>
      </Box>
      <Legend keys={[["c", "Serve Claude"], ["g", "Serve Antigravity"], ["u", "refresh"]]} />
    </Box>
  );
}
