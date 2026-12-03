// Inbox lane: threads of one workspace with filters All / Unread / Done, compose with an agent pick, and the thread view.
// Keys: ↑/↓ move · Enter open · f filter · c or @ compose · Esc cancel.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { INBOX_FILTERS, type InboxAgent, type InboxFilter, type Thread as ThreadT, type Workspace } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { agentName, enabledAgents, firstLine } from "./inboxUtil.ts";
import { ThreadView } from "./Thread.tsx";
import { Hint, Pick, TextField, Title } from "./ui.tsx";
import { relTime } from "./workspace/graph.ts";
import { useRerender } from "./workspace/Lane.tsx";

export const FILTER_LABEL: Record<InboxFilter, string> = { all: "All", unread: "Unread", done: "Done" };

/** Threads of a workspace under a filter, newest first. `all` is every thread that is not done. */
export function visibleThreads(threads: ThreadT[], workspace: string, filter: InboxFilter): ThreadT[] {
  return threads
    .filter((t) => t.workspace === workspace)
    .filter((t) => (filter === "done" ? t.done : filter === "unread" ? t.unread > 0 : !t.done));
}

type Mode = { m: "list" } | { m: "pick" } | { m: "text"; agent: InboxAgent } | { m: "thread"; id: string };

export function InboxLane({ client, workspace }: { client: DaemonClient; workspace: Workspace | undefined }) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [mode, setMode] = useState<Mode>({ m: "list" });
  const [error, setError] = useState<string>();
  useRerender(client);
  const wsId = workspace?.id;
  useEffect(() => {
    if (wsId) void client.readInboxThreads(wsId, filter);
  }, [client, wsId, filter]);

  if (!workspace) return <Box flexDirection="column"><Title>Inbox</Title><Text dimColor>No workspace yet. Press w to pick one.</Text></Box>;
  const agents = enabledAgents(client, workspace);
  const rows = visibleThreads(client.state.threads, workspace.id, filter);
  const back = () => setMode({ m: "list" });

  if (mode.m === "thread") return <ThreadView client={client} workspace={workspace} threadId={mode.id} onBack={back} />;

  const send = async (agent: InboxAgent, text: string) => {
    if (text.trim() === "") return back();
    const ack = await client.command("inbox.send", { workspace: workspace.id, agent, text: text.trim() });
    if (!ack.ok) setError(ack.error ?? "send failed");
    else setError(undefined);
    back();
  };

  return (
    <Box flexDirection="column">
      <Title>Inbox · {workspace.name}</Title>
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
            empty="No agent is enabled for this workspace. Turn one on in the Workspace lane, Agents tab."
            render={(a, sel) => <Text bold={sel}>@{agentName(a)}</Text>}
            onSelect={(a) => setMode({ m: "text", agent: a })}
            onCancel={back}
          />
          <Hint>↑/↓ · Enter pick · Esc cancel</Hint>
        </Box>
      ) : mode.m === "text" ? (
        <Box flexDirection="column">
          <TextField label={`@${agentName(mode.agent)}`} placeholder="what should it do?" onSubmit={(t) => void send(mode.agent, t)} onCancel={back} />
          <Hint>Enter send · Esc cancel</Hint>
        </Box>
      ) : (
        <Box flexDirection="column">
          <Pick
            items={rows}
            height={8}
            empty={filter === "all" ? "Nothing here yet. Press c to tag an agent." : filter === "unread" ? "Nothing unread." : "Nothing done."}
            render={(t, sel) => <Row t={t} sel={sel} />}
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
          <Hint>Enter open · f filter · c or @ new ask · w workspace</Hint>
        </Box>
      )}
    </Box>
  );
}

function Row({ t, sel }: { t: ThreadT; sel: boolean }) {
  const busy = t.status === "working" || t.status === "queued";
  const snippet = busy ? `${agentName(t.agent)} is on it` : (t.last?.sender === "owner" ? "Sent" : t.last?.preview ?? "");
  return (
    <Box flexDirection="column">
      <Text bold={sel}>
        <Text color="cyan">{t.unread > 0 ? "● " : "  "}</Text>
        {agentName(t.agent).padEnd(11)}
        <Text dimColor>{relTime(t.updated_at).padEnd(5)}</Text>
        {firstLine(t.title)}
        {t.done ? <Text dimColor>  done</Text> : null}
      </Text>
      <Text dimColor wrap="truncate-end">{"      "}{snippet}</Text>
    </Box>
  );
}
