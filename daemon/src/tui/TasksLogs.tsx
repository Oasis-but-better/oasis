// Tasks (list, transcript, Stop, Retry, note) and Logs (the event log, followed live, filter by session).

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import type { LogEvent, Task } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { eventLine, eventText, statusText, taskLine } from "./format.ts";
import { Hint, Note, Pick, TextField, Title } from "./ui.tsx";

export function Tasks({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [open, setOpen] = useState<Task | undefined>();
  const [mode, setMode] = useState<"view" | "note">("view");
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const tasks = [...client.state.tasks].sort((a, b) => b.id - a.id);
  const live = open ? client.state.tasks.find((t) => t.id === open.id) ?? open : undefined;

  useEffect(() => {
    if (open) void client.command("task.transcript", { task: open.id });
  }, [open?.id, client.state.tasks.find((t) => t.id === open?.id)?.status.kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (p: Promise<{ ok: boolean; error?: string }>, done: string) => {
    const a = await p;
    setMsg({ ok: a.ok, text: a.ok ? done : a.error ?? "failed" });
  };

  if (!live) {
    return (
      <Box key="list" flexDirection="column">
        <Title>Tasks</Title>
        <Pick items={tasks} height={16} empty="No tasks yet." render={(t, sel) => <Text bold={sel}>{taskLine(t, client.state.prs)}</Text>} onSelect={setOpen} onCancel={onBack} />
        <Hint>Enter open · Esc back</Hint>
      </Box>
    );
  }
  const transcript = (client.state.transcripts[String(live.id)] ?? []) as LogEvent[];
  return (
    <Box key="detail" flexDirection="column">
      <Title>#{live.id} {live.title}</Title>
      <Text>{live.provider} · {live.branch} · {statusText(live.status, client.state.prs)}</Text>
      <Box flexDirection="column" marginY={1}>
        {transcript.length === 0 ? <Text dimColor>(no transcript yet)</Text> : null}
        {transcript.slice(-18).map((e, i) => <Text key={i} dimColor={e.type === "tool_call" || e.type === "tool_result"}>{eventText(e)}</Text>)}
      </Box>
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      {mode === "note" ? (
        <TextField
          label="Note to the worker:"
          onCancel={() => setMode("view")}
          onSubmit={(text) => (setMode("view"), text.trim() ? void act(client.command("task.note", { task: live.id, text: text.trim() }), "note sent") : undefined)}
        />
      ) : (
        <Pick
          items={["Stop", "Retry", "Add a note", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={(t) =>
            t === "Stop" ? void act(client.command("task.stop", { task: live.id }), "stopped")
              : t === "Retry" ? void act(client.command("task.retry", { task: live.id }), "retrying")
              : t === "Add a note" ? setMode("note")
              : setOpen(undefined)
          }
          onCancel={() => setOpen(undefined)}
        />
      )}
    </Box>
  );
}

export function Logs({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState(false);
  const all = Object.values(client.state.events).flat();
  const shown = (filter ? all.filter((e) => e.session.includes(filter)) : all).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)).slice(-22);
  const sessions = Object.keys(client.state.events);
  return (
    <Box flexDirection="column">
      <Title>Logs{filter ? ` · session ${filter}` : ""}</Title>
      {shown.length === 0 ? <Text dimColor>No events.</Text> : null}
      {shown.map((e) => <Text key={`${e.session}:${e.seq}`} dimColor={e.type === "tool_call" || e.type === "tool_result"}>{eventLine(e)}</Text>)}
      {editing ? (
        <TextField label="Session filter (agent:<workspace> or worker:<task>):" initial={filter} onCancel={() => setEditing(false)} onSubmit={(v) => (setFilter(v.trim()), setEditing(false))} />
      ) : (
        <Pick
          items={["Filter by session", "Clear filter", "Back"]}
          height={3}
          render={(t) => <Text>{t}</Text>}
          onSelect={(t) => (t === "Filter by session" ? setEditing(true) : t === "Clear filter" ? setFilter("") : onBack())}
          onCancel={onBack}
        />
      )}
      <Hint>Following live · {sessions.length} sessions</Hint>
    </Box>
  );
}
