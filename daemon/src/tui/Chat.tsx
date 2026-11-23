// Chat with the lead: streamed reply, tool rows, cards answered with the keyboard, worker cards updating in place.
// Tab moves between the composer and the open card.

import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { askAnswers, chatView, type Card, type ChatRow } from "./chatView.ts";
import type { DaemonClient } from "./client.ts";
import { statusText } from "./format.ts";
import { Hint, Note, Pick, TextField } from "./ui.tsx";

const MAX_ROWS = 24;

function Row({ row }: { row: ChatRow }) {
  switch (row.kind) {
    case "user": return <Text color="cyan">you: {row.text}</Text>;
    case "agent": return <Text>{row.text}</Text>;
    case "tool":
      return (
        <Text dimColor>
          {row.status === "running" ? "…" : row.status === "ok" ? "✓" : "✗"} {row.tool.replace(/^oasis\./, "")} {row.summary}
        </Text>
      );
    case "note": return <Text dimColor>· {row.text}</Text>;
    case "error": return <Text color="red">error: {row.text}</Text>;
    case "ask":
      return <Text color="yellow">? {row.questions.map((q) => q.question).join(" / ")}{row.open ? "" : " (answered)"}</Text>;
    case "plan":
      // A propose_plan call the model sent with bad arguments: no id, no tasks. It retries on its own.
      if (row.id === "" && row.tasks.length === 0) return <Text dimColor>· plan call failed; the lead retried</Text>;
      return (
        <Box flexDirection="column">
          <Text color="yellow">Plan {row.id}{row.version ? ` v${row.version}` : ""}{row.started ? " (started)" : ""}</Text>
          {row.tasks.map((t, i) => (
            <Box key={i} flexDirection="column">
              <Text>  {i + 1}. {t.title} <Text dimColor>({t.repo})</Text></Text>
              {(t.criteria ?? []).map((c, j) => <Text key={j}>     - {c}</Text>)}
              {t.check ? <Text dimColor>     check: {t.check}</Text> : null}
              {t.evidence ? <Text dimColor>     evidence: {t.evidence}</Text> : null}
            </Box>
          ))}
        </Box>
      );
    case "approval":
      return <Text color="yellow">Approval for task #{row.task}: {row.command}{row.open ? "" : " (answered)"}</Text>;
    case "memory":
      return <Text color="yellow">Memory note: {row.note}{row.open ? "" : " (answered)"}</Text>;
  }
}

/** The keyboard side of one card. `send` runs a command and reports its error. */
function CardAnswer({ card, workspace, client, done, fail, later }: { card: Card; workspace: string; client: DaemonClient; done: () => void; fail: (m: string) => void; later: () => void }) {
  const [qi, setQi] = useState(0);
  const [picks, setPicks] = useState<{ pick?: number[]; text?: string }[]>([]);
  const [marked, setMarked] = useState<number[]>([]);
  const [mode, setMode] = useState<"pick" | "text" | "note">("pick");
  const run = async (p: ReturnType<DaemonClient["command"]>) => {
    const a = await p;
    if (!a.ok) fail(a.error ?? "failed");
    else done();
  };

  if (card.kind === "plan") {
    return (
      <Pick
        items={["Start the plan", "Not yet"]}
        render={(t) => <Text>{t}</Text>}
        onSelect={(t) => {
          if (t === "Not yet" || card.version === undefined) return later();
          void run(client.command("plan.start", { plan: card.id, version: card.version }));
        }}
      />
    );
  }
  if (card.kind === "approval") {
    if (mode === "note") {
      return (
        <TextField
          label="Note to the worker:"
          onCancel={() => setMode("pick")}
          onSubmit={(note) => void run(client.command("approval.deny", { task: card.task, call: card.workerCall ?? card.call, ...(note.trim() ? { note: note.trim() } : {}) }))}
        />
      );
    }
    const choose = (t: string) =>
      t === "Allow once" ? void run(client.command("approval.allow", { task: card.task, call: card.workerCall ?? card.call }))
        : t === "Deny" ? void run(client.command("approval.deny", { task: card.task, call: card.workerCall ?? card.call }))
        : setMode("note");
    return (
      <Pick
        items={["Allow once", "Deny", "Deny with a note"]}
        render={(t) => <Text>{t}</Text>}
        onSelect={choose}
        onKey={(i) => (i === "a" ? (choose("Allow once"), true) : i === "d" ? (choose("Deny"), true) : false)}
      />
    );
  }
  if (card.kind === "memory") {
    if (mode === "text") {
      return (
        <TextField
          label="Memory note:"
          initial={card.note}
          onCancel={() => setMode("pick")}
          onSubmit={(text) => void run(client.command("ask.answer", { workspace, call: card.call, answers: [{ text }] }))}
        />
      );
    }
    return (
      <Pick
        items={["Save", "Edit, then save", "Discard"]}
        render={(t) => <Text>{t}</Text>}
        onSelect={(t) =>
          t === "Save" ? void run(client.command("ask.answer", { workspace, call: card.call, answers: [{ text: card.note }] }))
            : t === "Discard" ? void run(client.command("ask.answer", { workspace, call: card.call, skipped: true }))
            : setMode("text")
        }
      />
    );
  }

  // ask: one question at a time; the answer goes out after the last
  const q = card.questions[qi]!;
  const next = (entry: { pick?: number[]; text?: string }) => {
    const all = [...picks, entry];
    if (qi + 1 < card.questions.length) {
      setPicks(all);
      setMarked([]);
      setMode("pick");
      return setQi(qi + 1);
    }
    void run(client.command("ask.answer", { workspace, call: card.call, answers: askAnswers(card, all) }));
  };
  if (mode === "text") return <TextField label={`${q.question} `} onCancel={() => setMode("pick")} onSubmit={(text) => next({ text })} />;
  const items = [...q.options.map((o, i) => ({ label: o, i })), { label: "Other (type an answer)", i: -1 }, { label: "Skip", i: -2 }];
  return (
    <Box flexDirection="column">
      <Text bold>{card.questions.length > 1 ? `(${qi + 1}/${card.questions.length}) ` : ""}{q.question}{q.multi ? " (Space marks, Enter confirms)" : ""}</Text>
      <Pick
        items={items}
        render={(o) => <Text>{q.multi && o.i >= 0 ? (marked.includes(o.i) ? "[x] " : "[ ] ") : ""}{o.label}</Text>}
        onKey={(input, o) => {
          if (input === " " && q.multi && o && o.i >= 0) return (setMarked((m) => (m.includes(o.i) ? m.filter((x) => x !== o.i) : [...m, o.i])), true);
          return false;
        }}
        onSelect={(o) => {
          if (o.i === -2) return void run(client.command("ask.answer", { workspace, call: card.call, skipped: true }));
          if (o.i === -1) return setMode("text");
          if (q.multi) return next({ pick: marked.length > 0 ? marked : [o.i] });
          next({ pick: [o.i] });
        }}
      />
    </Box>
  );
}

export function Chat({ client, workspace, onBack }: { client: DaemonClient; workspace: string; onBack: () => void }) {
  const view = chatView(client.state, workspace);
  const [focus, setFocus] = useState<"input" | "card">("card");
  const [msg, setMsg] = useState<string>();
  const [composer, setComposer] = useState(0);
  const cardFocus = focus === "card" && view.card !== undefined;
  const ws = client.state.workspaces.find((w) => w.id === workspace);

  useInput((_i, key) => {
    if (key.tab && view.card) setFocus(cardFocus ? "input" : "card");
  });

  const send = async (text: string) => {
    if (text.trim() === "") return;
    setComposer((n) => n + 1);
    const a = await client.command("chat.send", { workspace, text });
    setMsg(a.ok ? undefined : a.error);
  };
  const recent = view.rows.slice(-MAX_ROWS);

  return (
    <Box flexDirection="column">
      <Text bold>{ws?.name ?? workspace} <Text dimColor>· lead {ws?.agent_provider}{ws?.agent_model ? `/${ws.agent_model}` : ""}{view.busy ? " · working…" : ""}</Text></Text>
      <Box flexDirection="column" marginY={1}>
        {view.rows.length > recent.length ? <Text dimColor>… {view.rows.length - recent.length} earlier</Text> : null}
        {recent.map((r, i) => <Row key={i} row={r} />)}
        {view.streaming ? <Text>{view.streaming}<Text dimColor>▍</Text></Text> : null}
      </Box>
      {view.workers.length > 0 ? (
        <Box flexDirection="column" borderStyle="round" paddingX={1}>
          {view.workers.slice(-6).map((t) => (
            <Text key={t.id}>#{t.id} {t.title} <Text dimColor>{t.provider} · {statusText(t.status, client.state.prs)}</Text></Text>
          ))}
        </Box>
      ) : null}
      {view.card ? (
        <Box flexDirection="column" borderStyle="single" paddingX={1} borderColor={cardFocus ? "yellow" : "gray"}>
          {cardFocus ? (
            <CardAnswer key={view.card.kind + (view.card as { call?: string }).call + (view.card as { id?: string }).id} card={view.card} workspace={workspace} client={client} done={() => setMsg(undefined)} fail={setMsg} later={() => setFocus("input")} />
          ) : (
            <Text dimColor>An answer is waiting. Tab to answer.</Text>
          )}
        </Box>
      ) : null}
      {msg ? <Note ok={false}>{msg}</Note> : null}
      {!cardFocus ? <TextField key={composer} label="›" placeholder="Message the lead" onSubmit={(t) => void send(t)} onCancel={onBack} /> : null}
      <Hint>{cardFocus ? "Answer the card. Tab: composer" : view.card ? "Tab: answer the card · Esc back" : "Enter send · Esc back"}</Hint>
    </Box>
  );
}
