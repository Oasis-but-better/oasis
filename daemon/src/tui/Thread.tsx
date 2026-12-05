// Thread view: owner messages, agent replies as terminal Markdown, attachments, system notes.
// Keys: r reply · R reply in a new session · d done · o reopen · F forward · i session details · Esc/← back.

import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import type { InboxAgent, Message, Workspace } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { agentName, enabledAgents, workedText } from "./inboxUtil.ts";
import { Markdown } from "./markdown.tsx";
import { Hint, Pick, TextField } from "./ui.tsx";
import { relTime } from "./workspace/graph.ts";
import { useRerender } from "./workspace/Lane.tsx";

type Mode =
  | { m: "view" }
  | { m: "reply"; fresh: boolean; handover?: InboxAgent; draft?: string; picking?: boolean }
  | { m: "forward" }
  | { m: "session" };

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function ThreadView({ client, workspace, threadId, onBack }: { client: DaemonClient; workspace: Workspace; threadId: string; onBack: () => void }) {
  const [mode, setMode] = useState<Mode>({ m: "view" });
  const [error, setError] = useState<string>();
  useRerender(client);
  const thread = client.state.threads.find((t) => t.id === threadId);
  const messages = client.state.messages[threadId] ?? [];

  useEffect(() => {
    void client.readInboxThread(threadId);
    void client.command("inbox.read", { thread: threadId });
  }, [client, threadId]);
  // A reply that lands while the thread is open counts as read.
  const unread = thread?.unread ?? 0;
  useEffect(() => {
    if (unread > 0) void client.command("inbox.read", { thread: threadId });
  }, [client, threadId, unread]);

  const act = async (p: ReturnType<typeof client.command>) => {
    const ack = await p;
    setError(ack.ok ? undefined : ack.error ?? "failed");
    return ack;
  };
  const view = () => setMode({ m: "view" });

  useInput((input, key) => {
    if (key.escape || key.leftArrow) return onBack();
    if (!thread) return;
    if (input === "r") return setMode({ m: "reply", fresh: false });
    if (input === "R") return setMode({ m: "reply", fresh: true });
    if (input === "d" && !thread.done) return void act(client.command("inbox.done", { thread: threadId }));
    if (input === "o" && thread.done) return void act(client.command("inbox.reopen", { thread: threadId }));
    if (input === "F") return setMode({ m: "forward" });
    if (input === "i") {
      void client.readInboxSession(threadId);
      return setMode({ m: "session" });
    }
  }, { isActive: mode.m === "view" });
  useInput((_i, key) => {
    if (key.escape || key.leftArrow) view();
  }, { isActive: mode.m === "session" });

  if (!thread) return <Text dimColor>Opening the thread…</Text>;
  const name = agentName(thread.agent);
  const mac = client.state.machine?.name;
  const meta = [workspace.name, mac, thread.forwarded_from ? "forwarded" : undefined].filter(Boolean).join(" · ");

  if (mode.m === "session") return <Session client={client} threadId={threadId} />;
  if (mode.m === "forward") {
    const others = enabledAgents(client, workspace).filter((a) => a !== thread.agent);
    return (
      <Box flexDirection="column">
        <Text bold>Forward to another agent</Text>
        <Pick
          items={others}
          empty="No other agent is enabled for this workspace."
          render={(a, sel) => <Text bold={sel}>@{agentName(a)}</Text>}
          onSelect={(a: InboxAgent) => {
            void act(client.command("inbox.forward", { thread: threadId, agent: a })).then(view);
          }}
          onCancel={view}
        />
        <Hint>Enter forward · Esc cancel</Hint>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text bold>{thread.title}</Text>
      <Text dimColor>{meta}</Text>
      {thread.handoff_from ? <Text dimColor>Handed over from {thread.handoff_from.machine}</Text> : null}
      {thread.handoff_to ? <Text dimColor>Handed over to {thread.handoff_to.machine}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {messages.length === 0 ? <Text dimColor>Loading messages…</Text> : null}
        {messages.map((m, i) => (
          <Box key={m.id} flexDirection="column">
            {i > 0 ? <Box marginBottom={1}><Text dimColor>{"─".repeat(24)}</Text></Box> : null}
            <MessageView m={m} agent={thread.agent} subject={i === 0 ? thread.title : undefined} />
          </Box>
        ))}
      </Box>
      {thread.status === "working" || thread.status === "queued" ? (
        <Box flexDirection="column">
          <Text color="cyan">{name} is working</Text>
          {thread.activity ? <Text dimColor>{thread.activity.text}</Text> : null}
        </Box>
      ) : null}
      {error ? <Text color="red">{error}</Text> : null}
      {mode.m === "reply" ? (
        mode.picking ? (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>Hand over to another agent</Text>
            <Pick
              items={enabledAgents(client, workspace).filter((a) => a !== thread.agent)}
              empty="No other agent is enabled for this workspace."
              render={(a, sel) => <Text bold={sel}>@{agentName(a)}</Text>}
              onSelect={(a: InboxAgent) => setMode({ ...mode, handover: a, picking: false })}
              onCancel={() => setMode({ ...mode, picking: false })}
            />
            <Hint>Enter select · Esc cancel</Hint>
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            {mode.handover ? <Text color="cyan">Hand over to {agentName(mode.handover)}</Text> : null}
            <TextField
              label={mode.fresh ? "Reply (new session):" : "Reply:"}
              initial={mode.draft ?? ""}
              placeholder={`Reply to ${name}, or @ to hand over`}
              onAt={(draft) => setMode({ ...mode, draft, picking: true })}
              onSubmit={(t) => {
                if (t.trim() === "") return view();
                const args = {
                  thread: threadId,
                  text: t.trim(),
                  ...(mode.fresh ? { fresh: true } : {}),
                  ...(mode.handover ? { agent: mode.handover } : {}),
                };
                void act(client.command("inbox.reply", args)).then(view);
              }}
              onCancel={view}
            />
            <Hint>Enter send · @ hand over · Esc cancel</Hint>
          </Box>
        )
      ) : (
        <Hint>
          {thread.done ? "Done · o reopen" : "r reply · R reply in a new session · d done"} · F forward · i session · Esc back
        </Hint>
      )}
    </Box>
  );
}

function MessageView({ m, agent, subject }: { m: Message; agent: InboxAgent; subject?: string }) {
  if (m.sender === "system") return <Box marginBottom={1}><Text dimColor>· {m.body}</Text></Box>;
  const own = m.sender === "owner";
  const label = agentName(own ? agent : (m.agent ?? agent));
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text>
        <Text bold color={own ? undefined : "cyan"}>{own ? `You to ${label}` : `${label} to you`}</Text>
        {!own && m.kind === "question" ? <Text color="yellow"> asks</Text> : null}
        <Text dimColor>  {relTime(m.created_at)}</Text>
      </Text>
      <Markdown body={bodyUnderSubject(m.body, subject)} />
      {m.pr_url ? <Text>PR: <Text underline>{m.pr_url}</Text></Text> : null}
      {m.attachments.map((a) => (
        <Text key={a.id} dimColor>  attachment: {a.name} ({a.sha256.slice(0, 8)}, {a.mime}, {size(a.bytes)}{a.width ? `, ${a.width}x${a.height}` : ""})</Text>
      ))}
    </Box>
  );
}

function Session({ client, threadId }: { client: DaemonClient; threadId: string }) {
  const s = client.state.inboxSessions[threadId];
  if (!s) return <Text dimColor>Reading session details…</Text>;
  return (
    <Box flexDirection="column">
      <Text bold>Session · {agentName(s.agent)}</Text>
      <Text>Session id: {s.vendor_session ?? "none yet"}</Text>
      <Text>Folder: {s.folder}</Text>
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>Runs</Text>
        {s.runs.length === 0 ? <Text dimColor>  none</Text> : null}
        {s.runs.map((r) => {
          const worked = r.started_at && r.ended_at ? ` · Worked ${workedText(Date.parse(r.ended_at) - Date.parse(r.started_at))}` : "";
          return (
            <Text key={r.id}>
              {"  "}{r.id.slice(0, 8)} {r.state}{r.outcome ? ` · ${r.outcome}` : ""}{r.started_at ? ` · ${relTime(r.started_at)}` : ""}{worked}
              {r.exit_code !== undefined ? ` · exit ${r.exit_code}` : ""}
              {r.denials.length > 0 ? <Text color="yellow"> · denied: {r.denials.join(", ")}</Text> : null}
            </Text>
          );
        })}
      </Box>
      {s.resume_command ? (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>Continue by hand on the Mac</Text>
          <Text>  {s.resume_command}</Text>
        </Box>
      ) : null}
      <Hint>Esc back</Hint>
    </Box>
  );
}

/** A message body without its first line when that line is the thread's subject (shown above it already). */
export function bodyUnderSubject(body: string, subject?: string): string {
  if (!subject) return body;
  const lines = body.split("\n");
  if (lines[0]?.trim() !== subject.trim()) return body;
  lines.shift();
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
  return lines.join("\n");
}
