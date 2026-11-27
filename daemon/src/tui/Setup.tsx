// First-run setup in TUI: checks, Workspace Home & skills, Tailscale QR & autostart.

import { mkdirSync, writeFileSync } from "node:fs";
import { Box, Text, useStdout } from "ink";
import { useEffect, useState } from "react";
import { blockingFailures, runChecks, type CheckResult } from "../cli/checks.ts";
import { daemonRunning, startDaemon, stopDaemon } from "../cli/daemonctl.ts";
import { autostartOn } from "../cli/launchd.ts";
import { formatCheck } from "../cli/onboarding.ts";
import { tailnetStep, type TailnetStepResult } from "../cli/tailnetStep.ts";
import type { ReadinessCheck } from "../contract/index.ts";
import { powerWarnings } from "../daemon/readiness.ts";
import { missingSkills, SKILLS_SETUP_HINT } from "../skills/skills.ts";
import { useServices } from "./services.ts";
import { Hint, Note, Pick } from "./ui.tsx";

const STEPS = ["Checks", "Workspace Home & skills", "Tailscale & autostart"];

export function Setup({ onDone, onQuit }: { onDone: () => void; onQuit: () => void }) {
  const [step, setStep] = useState(0);
  const next = () => setStep((s) => s + 1);
  const prev = () => setStep((s) => Math.max(0, s - 1));
  return (
    <Box flexDirection="column">
      <Text bold>Oasis setup <Text dimColor>· step {Math.min(step, 2) + 1} of 3 · {STEPS[Math.min(step, 2)]}</Text></Text>
      <Box marginTop={1} flexDirection="column">
        {step === 0 ? <Checks onNext={next} onQuit={onQuit} /> : null}
        {step === 1 ? <Folders onNext={next} onBack={prev} /> : null}
        {step === 2 ? <Finish onDone={onDone} onBack={prev} /> : null}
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
      {results.flatMap((r, i) => formatCheck(r).map((l, j) => (
        <Text key={`${i}-${j}`} color={r.status === "ok" ? "green" : r.status === "missing" && r.required ? "red" : undefined}>{l}</Text>
      )))}
      {blockers.length > 0 ? <Note ok={false}>Fix {blockers.map((b) => b.label).join(", ")}, then check again.</Note> : null}
      <Box marginTop={1}>
        <Pick
          items={blockers.length > 0 ? ["Check again", "Quit"] : ["Continue", "Check again"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={(t) => (t === "Continue" ? onNext() : t === "Quit" ? onQuit() : setRun((n) => n + 1))}
          onCancel={onQuit}
        />
      </Box>
      <Hint>↑/↓ move · →/Enter select · q quit</Hint>
    </Box>
  );
}

function Folders({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const { ctx } = useServices();
  const { paths } = ctx;
  const skillsOk = missingSkills().length === 0;
  useEffect(() => {
    for (const dir of [paths.root, paths.data, paths.logs, paths.workspaces]) mkdirSync(dir, { recursive: true });
  }, [paths]);
  return (
    <Box flexDirection="column">
      <Text>{paths.root}  <Text dimColor>(data, database, logs)</Text></Text>
      <Text>{paths.workspaces}  <Text dimColor>(Workspace Home)</Text></Text>
      <Text color={skillsOk ? "green" : "yellow"}>agent-kit: {skillsOk ? "ready in ~/.agents/skills" : `not installed. ${SKILLS_SETUP_HINT}`}</Text>
      <Box marginTop={1}>
        <Pick
          items={["Continue", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={(t) => (t === "Continue" ? onNext() : onBack())}
          onCancel={onBack}
        />
      </Box>
      <Hint>→/Enter continue · ←/Esc back</Hint>
    </Box>
  );
}

function Finish({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const { ctx } = useServices();
  const { stdout } = useStdout();
  const wide = ((stdout as { columns?: number } | undefined)?.columns ?? 80) >= 86;
  const [tail, setTail] = useState<TailnetStepResult>();
  const [run, setRun] = useState(0);
  const [busy, setBusy] = useState(false);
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

  const infoAndActions = (
    <Box flexDirection="column">
      {!tail ? <Text dimColor>checking Tailscale…</Text> : tail.lines.map((l, i) => <Text key={i} color={tail.ok ? undefined : "yellow"}>{l}</Text>)}
      {power.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text>Power settings for 24/7 Mac:</Text>
          {power.map((c) => <Text key={c.id} color="yellow">{c.title}: {c.detail}{c.hint ? ` · ${c.hint}` : ""}</Text>)}
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        {busy ? <Text dimColor>starting Oasis…</Text> : (
          <Pick
            items={[...(tail && !tail.ok ? ["Check again"] : []), "Start Oasis at login (autostart)", "Skip autostart (start now)", "Back"]}
            render={(t) => <Text>{t}</Text>}
            onSelect={async (t) => {
              if (t === "Back") return onBack();
              if (t === "Check again") return setRun((n) => n + 1);
              setBusy(true);
              if (t.startsWith("Skip")) {
                if (!daemonRunning(ctx)) {
                  const r = await startDaemon(ctx);
                  if (!r.ok) {
                    setBusy(false);
                    return setAuto(r.message);
                  }
                }
                setBusy(false);
                return finish();
              }
              if (daemonRunning(ctx)) await stopDaemon(ctx);
              const r = await autostartOn(ctx);
              setBusy(false);
              setAuto(r.message);
              if (r.ok) finish();
            }}
            onCancel={onBack}
          />
        )}
      </Box>
      {auto ? <Note ok={false}>{auto}</Note> : null}
      <Hint>Setup is saved when you finish · ←/Esc back</Hint>
    </Box>
  );

  if (tail?.qr && wide) {
    return (
      <Box flexDirection="row">
        <Box flexDirection="column" marginRight={2}>
          {tail.qr.map((l, i) => <Text key={i}>{l}</Text>)}
        </Box>
        {infoAndActions}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {tail?.qr ? <Box marginBottom={1} flexDirection="column">{tail.qr.map((l, i) => <Text key={i}>{l}</Text>)}</Box> : null}
      {infoAndActions}
    </Box>
  );
}
