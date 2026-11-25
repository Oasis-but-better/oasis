// First-run setup: checks, folders, lead agent, other keys, workers, Tailscale and autostart.

import { mkdirSync, writeFileSync } from "node:fs";
import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { blockingFailures, runChecks, type CheckResult } from "../cli/checks.ts";
import { daemonRunning, stopDaemon } from "../cli/daemonctl.ts";
import { autostartOn } from "../cli/launchd.ts";
import { tailnetStep, type TailnetStepResult } from "../cli/tailnetStep.ts";
import { formatCheck } from "../cli/onboarding.ts";
import type { CommandArgs, ReadinessCheck, WorkerProvider } from "../contract/index.ts";
import { powerWarnings } from "../daemon/readiness.ts";
import { LeadSetup } from "./LeadSetup.tsx";
import { saveKey } from "./leadChoice.ts";
import { useDaemon, useServices } from "./services.ts";
import { Hint, Note, Pick, TextField, Title } from "./ui.tsx";

const STEPS = ["Checks", "Folders", "Lead agent", "Other keys", "Workers", "Tailscale and autostart"];

const WORKERS: { id: WorkerProvider; label: string }[] = [
  { id: "antigravity", label: "Antigravity (default)" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
];

export function Setup({ onDone, onQuit }: { onDone: () => void; onQuit: () => void }) {
  const [step, setStep] = useState(0);
  const next = () => setStep((s) => s + 1);
  const prev = () => setStep((s) => Math.max(0, s - 1));
  return (
    <Box flexDirection="column">
      <Text bold>Oasis setup <Text dimColor>· step {Math.min(step, 5) + 1} of 6 · {STEPS[Math.min(step, 5)]}</Text></Text>
      <Box marginTop={1} flexDirection="column">
        {step === 0 ? <Checks onNext={next} onQuit={onQuit} /> : null}
        {step === 1 ? <Folders onNext={next} /> : null}
        {step === 2 ? <LeadStep onNext={next} onBack={prev} /> : null}
        {step === 3 ? <OtherKeys onNext={next} onBack={prev} /> : null}
        {step === 4 ? <Workers onNext={next} onBack={prev} /> : null}
        {step === 5 ? <Finish onDone={onDone} onBack={prev} /> : null}
      </Box>
    </Box>
  );
}

function Checks({ onNext, onQuit }: { onNext: () => void; onQuit: () => void }) {
  const { ctx } = useServices();
  const [results, setResults] = useState<CheckResult[]>();
  const [run, setRun] = useState(0);
  useEffect(() => {
    setResults(undefined);
    void runChecks(ctx.runner).then(setResults);
  }, [run, ctx]);
  if (!results) return <Text dimColor>checking this Mac…</Text>;
  const blockers = blockingFailures(results);
  return (
    <Box flexDirection="column">
      {results.flatMap((r, i) => formatCheck(r).map((l, j) => <Text key={`${i}-${j}`} color={r.status === "ok" ? "green" : r.status === "missing" && r.required ? "red" : undefined}>{l}</Text>))}
      {blockers.length > 0 ? <Note ok={false}>Fix {blockers.map((b) => b.label).join(", ")}, then check again.</Note> : null}
      <Box marginTop={1}>
        <Pick
          items={blockers.length > 0 ? ["Check again", "Quit"] : ["Continue", "Check again"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={(t) => (t === "Continue" ? onNext() : t === "Quit" ? onQuit() : setRun((n) => n + 1))}
        />
      </Box>
    </Box>
  );
}

function Folders({ onNext }: { onNext: () => void }) {
  const { ctx } = useServices();
  const { paths } = ctx;
  useEffect(() => {
    for (const dir of [paths.root, paths.data, paths.logs, paths.workspaces]) mkdirSync(dir, { recursive: true });
  }, [paths]);
  return (
    <Box flexDirection="column">
      <Text>{paths.root}  <Text dimColor>(data, database, logs)</Text></Text>
      <Text>{paths.workspaces}  <Text dimColor>(workspaces)</Text></Text>
      <Box marginTop={1}><Pick items={["Continue"]} render={(t) => <Text>{t}</Text>} onSelect={onNext} /></Box>
    </Box>
  );
}

function LeadStep({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const { client, error } = useDaemon();
  if (error) {
    return (
      <Box flexDirection="column">
        <Note ok={false}>{error}</Note>
        <Pick items={["Back"]} render={(t) => <Text>{t}</Text>} onSelect={onBack} />
      </Box>
    );
  }
  if (!client) return <Text dimColor>starting the daemon…</Text>;
  return <LeadSetup client={client} onDone={onNext} onCancel={onBack} />;
}

function OtherKeys({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const { client } = useDaemon();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  if (!client) return <Text dimColor>connecting…</Text>;
  return (
    <Box flexDirection="column">
      <Title>Groq (dictation, optional)</Title>
      <Text dimColor>Stored in the macOS Keychain. Input is hidden. Enter alone skips. Paste 3–5 keys separated by spaces or commas; dictation rotates them so a rate limit on one key does not stop it.</Text>
      <TextField
        label="Groq API keys:"
        hidden
        onCancel={onBack}
        onSubmit={async (v) => {
          if (v.trim() === "") return onNext();
          try {
            await saveKey(client, "groq", v.trim());
            onNext();
          } catch (e) {
            setMsg({ ok: false, text: (e as Error).message });
          }
        }}
      />
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
    </Box>
  );
}

function Workers({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const { client } = useDaemon();
  const [worker, setWorker] = useState<WorkerProvider>();
  const [msg, setMsg] = useState<string>();
  if (!client) return <Text dimColor>connecting…</Text>;
  const save = async (args: CommandArgs<"settings.update">) => {
    const a = await client.command("settings.update", args);
    if (!a.ok) setMsg(a.error ?? "failed");
    return a.ok;
  };
  if (!worker) {
    return (
      <Box flexDirection="column">
        <Title>Default worker CLI</Title>
        <Pick
          items={WORKERS}
          render={(w) => <Text>{w.label}</Text>}
          onSelect={async (w) => ((await save({ worker_provider: w.id })) ? setWorker(w.id) : undefined)}
          onCancel={onBack}
        />
        {msg ? <Note ok={false}>{msg}</Note> : null}
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      <Title>Max workers per Mac</Title>
      <TextField
        label="Workers:"
        initial="3"
        onCancel={() => setWorker(undefined)}
        onSubmit={async (v) => {
          const n = v.trim() === "" ? 3 : /^\d+$/.test(v.trim()) ? Number(v) : 0;
          if (n < 1) return setMsg("Type a whole number, 1 or more.");
          if (await save({ max_workers: n })) onNext();
        }}
      />
      {msg ? <Note ok={false}>{msg}</Note> : null}
    </Box>
  );
}

function Finish({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const { ctx } = useServices();
  const [tail, setTail] = useState<TailnetStepResult>();
  const [run, setRun] = useState(0);
  const [auto, setAuto] = useState<string>();
  const [power, setPower] = useState<ReadinessCheck[]>([]);
  useEffect(() => {
    void powerWarnings(ctx.runner).then(setPower);
  }, [ctx]);
  useEffect(() => {
    setTail(undefined);
    void tailnetStep(ctx.runner).then(setTail);
  }, [ctx, run]);
  const finish = () => {
    writeFileSync(ctx.paths.setupFile, JSON.stringify({ completedAt: ctx.clock.now().toISOString(), version: ctx.version }, null, 2) + "\n");
    onDone();
  };
  return (
    <Box flexDirection="column">
      {!tail ? <Text dimColor>checking Tailscale…</Text> : tail.lines.map((l, i) => <Text key={i} color={tail.ok ? undefined : "yellow"}>{l}</Text>)}
      {power.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text>Power settings for a Mac that runs 24/7:</Text>
          {power.map((c) => <Text key={c.id} color="yellow">{c.title}: {c.detail}{c.hint ? `. Run: ${c.hint}` : ""}</Text>)}
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        <Pick
          items={[...(tail && !tail.ok ? ["Check again"] : []), "Start Oasis at login (autostart)", "Skip autostart", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={async (t) => {
            if (t === "Back") return onBack();
            if (t === "Check again") return setRun((n) => n + 1);
            if (t.startsWith("Skip")) return finish();
            if (daemonRunning(ctx)) await stopDaemon(ctx);
            const r = await autostartOn(ctx);
            setAuto(r.message);
            if (r.ok) finish();
          }}
          onCancel={onBack}
        />
      </Box>
      {auto ? <Text>{auto}</Text> : null}
      <Hint>Setup is saved when you finish.</Hint>
    </Box>
  );
}
