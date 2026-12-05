// Inbox lane: threads of every workspace of this Mac with filters All / Unread / Done, compose (agent, then workspace), and the thread view.
// Keys: ↑/↓ move · Enter open · f filter · c or @ compose · Esc cancel.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { INBOX_AGENTS, INBOX_FILTERS, type InboxAgent, type InboxFilter, type Thread as ThreadT, type Workspace } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { agentEnabled, agentName, firstLine } from "./inboxUtil.ts";
import { ThreadView } from "./Thread.tsx";
import { Hint, Pick, TextField, Title } from "./ui.tsx";
import { relTime } from "./workspace/graph.ts";
import { useRerender } from "./workspace/Lane.tsx";

export const FILTER_LABEL: Record<InboxFilter, string> = { all: "All", unread: "Unread", done: "Done" };

/** Threads of every workspace under a filter, newest first. `all` is every thread that is not done. */
export function visibleThreads(threads: ThreadT[], filter: InboxFilter): ThreadT[] {
  return [...threads]
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
    .filter((t) => (filter === "done" ? t.done : filter === "unread" ? t.unread > 0 : !t.done));
}

type Mode = { m: "list" } | { m: "pick" } | { m: "pickWs"; agent: InboxAgent } | { m: "text"; agent: InboxAgent; ws: Workspace } | { m: "thread"; id: string };

/** `workspace` is the current workspace: the default for a new ask. Rows come from every workspace. */
export function InboxLane({ client, workspace, onOpenThread }: { client: DaemonClient; workspace: Workspace | undefined; onOpenThread?: (threadId: string | undefined) => void }) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [mode, setMode] = useState<Mode>({ m: "list" });
  const [error, setError] = useState<string>();
  useRerender(client);
  useEffect(() => {
    void client.readInboxThreads(undefined, filter);
  }, [client, filter]);
  const openThreadId = mode.m === "thread" ? mode.id : undefined;
  useEffect(() => {
    onOpenThread?.(openThreadId);
    return () => onOpenThread?.(undefined);
  }, [onOpenThread, openThreadId]);

  const live = client.state.workspaces.filter((w) => !w.archived);
  const nameOf = (id: string) => client.state.workspaces.find((w) => w.id === id)?.name ?? id;
  const agents = INBOX_AGENTS.filter((a) => live.some((w) => agentEnabled(client, w, a)));
  const rows = visibleThreads(client.state.threads, filter);
  const back = () => setMode({ m: "list" });

  if (mode.m === "thread") {
    const open = client.state.threads.find((t) => t.id === mode.id);
    const tw = client.state.workspaces.find((w) => w.id === open?.workspace) ?? workspace;
    if (tw) return <ThreadView client={client} workspace={tw} threadId={mode.id} onBack={back} />;
  }

  const send = async (agent: InboxAgent, ws: Workspace, text: string) => {
    if (text.trim() === "") return back();
    const ack = await client.command("inbox.send", { workspace: ws.id, agent, text: text.trim() });
    if (!ack.ok) setError(ack.error ?? "send failed");
    else setError(undefined);
    back();
  };

  return (
    <Box flexDirection="column">
      <Title>Inbox</Title>
      <Box marginBottom={1}>
        {INBOX_FILTERS.map((f) => (
          <Box key={f} marginRight={2}>
            <Text bold={f === filter} inverse={f === filter} dimColor={f !== filter}>{` ${FILTER_LABEL[f]} `}</Text>
          </Box>
        ))}
      </Box>
      {mode.m === "pick" ? (
        <Box flexDirection="column">
          <Text>Tag an agent</Text>
          <Pick
            items={agents}
            empty="No agent is enabled in any workspace. Turn one on in the Workspace lane, Agents tab."
            render={(a, sel) => <Text bold={sel}>@{agentName(a)}</Text>}
            onSelect={(a) => setMode({ m: "pickWs", agent: a })}
            onCancel={back}
          />
          <Hint>↑/↓ · Enter pick · Esc cancel</Hint>
        </Box>
      ) : mode.m === "pickWs" ? (
        <PickWorkspace client={client} agent={mode.agent} current={workspace} onPick={(ws) => setMode({ m: "text", agent: mode.agent, ws })} onCancel={back} />
      ) : mode.m === "text" ? (
        <Box flexDirection="column">
          <TextField label={`@${agentName(mode.agent)} · ${mode.ws.name}`} placeholder="what should it do?" onSubmit={(t) => void send(mode.agent, mode.ws, t)} onCancel={back} />
          <Hint>Enter send · Esc cancel</Hint>
        </Box>
      ) : (
        <Box flexDirection="column">
          <Pick
            items={rows}
            height={8}
            empty={filter === "all" ? "Nothing here yet. Press c to tag an agent." : filter === "unread" ? "Nothing unread." : "Nothing done."}
            render={(t, sel) => <Row t={t} sel={sel} workspace={nameOf(t.workspace)} />}
            onSelect={(t) => setMode({ m: "thread", id: t.id })}
            onKey={(input) => {
              if (input === "f") {
                setFilter((f) => INBOX_FILTERS[(INBOX_FILTERS.indexOf(f) + 1) % INBOX_FILTERS.length]!);
                return true;
              }
              if (input === "c" || input === "@") {
                setError(undefined);
                setMode({ m: "pick" });
                return true;
              }
              return false;
            }}
          />
          {error ? <Text color="red">{error}</Text> : null}
          <Hint>Enter open · f filter · c or @ new ask · w current workspace</Hint>
        </Box>
      )}
    </Box>
  );
}

function Row({ t, sel, workspace }: { t: ThreadT; sel: boolean; workspace: string }) {
  const busy = t.status === "working" || t.status === "queued";
  const snippet = busy ? (t.activity?.text ?? `${agentName(t.agent)} is working`) : (t.last?.sender === "owner" ? "Sent" : t.last?.preview ?? "");
  return (
    <Box flexDirection="column">
      <Text bold={sel}>
        <Text color="cyan">{t.unread > 0 ? "● " : "  "}</Text>
        {agentName(t.agent)}
        <Text dimColor> · </Text>
        <Text color="magenta">{workspace.slice(0, 14)}</Text>
        <Text dimColor>{"  "}{relTime(t.updated_at).padEnd(5)}</Text>
        {firstLine(t.title)}
        {t.done ? <Text dimColor>  done</Text> : null}
      </Text>
      <Text dimColor wrap="truncate-end">{"      "}{snippet}</Text>
    </Box>
  );
}

/** Second compose step: the workspaces where the agent is on. The current workspace starts selected. */
function PickWorkspace({ client, agent, current, onPick, onCancel }: { client: DaemonClient; agent: InboxAgent; current: Workspace | undefined; onPick: (w: Workspace) => void; onCancel: () => void }) {
  const items = client.state.workspaces.filter((w) => !w.archived && agentEnabled(client, w, agent));
  const start = Math.max(0, items.findIndex((w) => w.id === current?.id));
  return (
    <Box flexDirection="column">
      <Text>Workspace for @{agentName(agent)}</Text>
      <Pick
        items={items}
        start={start}
        match={(w) => w.name}
        empty="This agent is off in every workspace."
        render={(w, sel) => <Text bold={sel}>{w.name}{w.id === current?.id ? <Text dimColor>  current</Text> : null}</Text>}
        onSelect={onPick}
        onCancel={onCancel}
      />
      <Hint>↑/↓ · Enter pick · Esc cancel</Hint>
    </Box>
  );
}
