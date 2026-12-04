// Machine lane: the Mac's status, agents and sign-ins, GitHub, and the workspaces list. Mirrors the iOS Machine lane.

import { Box, Text } from "ink";
import type { Workspace } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { Hint, Pick, Title } from "./ui.tsx";

export function formatUptime(startedAt: string | undefined, now = Date.now()): string | undefined {
  if (!startedAt) return undefined;
  const ms = now - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "under 1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

type Row =
  | { kind: "workspace"; ws: Workspace }
  | { kind: "new" }
  | { kind: "pair" }
  | { kind: "settings" };

export interface MachineProps {
  client: DaemonClient;
  /** Unread threads per workspace id; zero when the daemon has no inbox yet. */
  unread: (workspaceId: string) => number;
  onOpenWorkspace: (id: string) => void;
  /** Opens the create flows (they live on the Workspace lane). */
  onNewWorkspace: () => void;
  onPair: () => void;
  onSettings: () => void;
}

export function MachineLane({ client, unread, onOpenWorkspace, onNewWorkspace, onPair, onSettings }: MachineProps) {
  const st = client.state;
  const m = st.machine;
  const uptime = formatUptime(m?.started_at);
  const tailscale = st.tools.find((t) => t.name.toLowerCase() === "tailscale");
  const tailText = m?.tailnet ?? m?.host ?? (tailscale ? (tailscale.installed ? "installed, not connected" : "missing") : "unknown");
  const awake = st.keepAwake ? (st.keepAwake.held ? `holding (${st.keepAwake.reason})` : "off") : "unknown";
  const active = st.workspaces.filter((w) => !w.archived);
  const rows: Row[] = [
    ...active.map((ws): Row => ({ kind: "workspace", ws })),
    { kind: "new" },
    { kind: "pair" },
    { kind: "settings" },
  ];
  return (
    <Box flexDirection="column">
      <Title>{m?.name ?? "This Mac"}{m?.model && m.model !== m.name ? ` · ${m.model}` : ""}</Title>
      <Text>Daemon      {m ? `v${m.version}` : "?"}{uptime ? ` · up ${uptime}` : ""} · {client.closed ? "reconnecting…" : "running"}</Text>
      <Text>Host        {m?.host ?? "?"}</Text>
      <Text>Tailscale   {tailText}</Text>
      <Text>Keep awake  {awake}</Text>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Agents</Text>
        {st.workerClis.length === 0 ? <Text dimColor>  (no agent data yet)</Text> : null}
        {st.workerClis.map((c) => {
          const who = [c.email ?? c.account, c.plan].filter(Boolean).join(" · ");
          const status = c.installed ? (c.signed_in ? `signed in${who ? ` (${who})` : ""}` : "installed, not signed in") : "not installed";
          return (
            <Text key={c.provider} color={c.signed_in ? "green" : "yellow"}>
              {"  "}{c.provider.padEnd(13)} {status}
            </Text>
          );
        })}
        <Text>
          {"  "}{"github".padEnd(13)} {st.githubLogin ? <Text color="green">signed in (@{st.githubLogin})</Text> : <Text color="yellow">not signed in</Text>}
        </Text>
        <Text dimColor>{"  "}{"browser".padEnd(13)} later</Text>
        <Text dimColor>{"  "}{"push".padEnd(13)} off</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Workspaces <Text dimColor>({active.length})</Text></Text>
        <Pick
          items={rows}
          height={10}
          render={(r, sel) => {
            if (r.kind === "workspace") {
              const n = unread(r.ws.id);
              return (
                <Text bold={sel}>
                  {r.ws.name.padEnd(22)}
                  <Text dimColor>{r.ws.repos.length} repo{r.ws.repos.length === 1 ? "" : "s"}</Text>
                  {n > 0 ? <Text color="cyan">  {n} unread</Text> : null}
                </Text>
              );
            }
            const label = r.kind === "new" ? "+ New workspace" : r.kind === "pair" ? "Pair device" : "Settings";
            return <Text bold={sel} dimColor={!sel}>{label}</Text>;
          }}
          onSelect={(r) => {
            if (r.kind === "workspace") return onOpenWorkspace(r.ws.id);
            if (r.kind === "new") return onNewWorkspace();
            if (r.kind === "pair") return onPair();
            return onSettings();
          }}
        />
      </Box>
      <Hint>→/Enter open · w switch workspace · s settings · 1/2/3 lanes · q quit</Hint>
    </Box>
  );
}
