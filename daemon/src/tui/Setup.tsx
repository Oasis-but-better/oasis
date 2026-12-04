// First-run setup in TUI:
//   1. Startup & core features (node, git; installable/fixable gh & Tailscale; optional Xcode)
//   2. Optional agent desktop apps (and their CLIs) & agent-kit skills (skippable, or install/sign in right here)
//   3. Workspace Home (~/.oasis & ~/Workspaces or ~/Oasis)
//   4. Tailscale QR & LaunchAgent autostart

import { mkdirSync, writeFileSync } from "node:fs";
import { Box, Text, useStdout } from "ink";
import { useEffect, useState } from "react";
import { blockingFailures, runChecks, type CheckResult } from "../cli/checks.ts";
import { daemonRunning, portOf, startDaemon, stopDaemon } from "../cli/daemonctl.ts";
import { coreActions, optionalCliActions, runSetupAction, type SetupAction } from "../cli/installers.ts";
import { autostartOn } from "../cli/launchd.ts";
import { formatCheck } from "../cli/onboarding.ts";
import { tailnetStep, type TailnetStepResult } from "../cli/tailnetStep.ts";
import type { ReadinessCheck } from "../contract/index.ts";
import { powerWarnings } from "../daemon/readiness.ts";
import { missingSkills } from "../skills/skills.ts";
import { useServices } from "./services.ts";
import { Hint, Note, Pick } from "./ui.tsx";

const STEPS = [
  "Startup & core features",
  "Agent apps & skills (optional)",
  "Workspace Home",
  "Tailscale & autostart",
];

const CORE_IDS = new Set(["node", "git", "gh", "tailscale", "xcode"]);
const CLI_IDS = new Set(["claude", "agy", "codex"]);

export function Setup({ onDone, onQuit }: { onDone: () => void; onQuit: () => void }) {
  const { ctx } = useServices();
  const [step, setStep] = useState(0);
  const [checks, setChecks] = useState<CheckResult[]>();
  const [scanId, setScanId] = useState(0);

  useEffect(() => {
    setChecks(undefined);
    void runChecks(ctx.runner).then(setChecks);
  }, [scanId, ctx]);

  const rescan = () => setScanId((n) => n + 1);
  const next = () => setStep((s) => s + 1);
  const prev = () => setStep((s) => Math.max(0, s - 1));

  return (
    <Box flexDirection="column">
      <Text bold>
        Oasis setup <Text dimColor>· step {Math.min(step, 3) + 1} of 4 · {STEPS[Math.min(step, 3)]}</Text>
      </Text>
      <Box marginTop={1} flexDirection="column">
        {step === 0 ? <CoreStep results={checks} onRescan={rescan} onNext={next} onQuit={onQuit} /> : null}
        {step === 1 ? <OptionalClisStep results={checks} onRescan={rescan} onNext={next} onBack={prev} /> : null}
        {step === 2 ? <Folders onNext={next} onBack={prev} /> : null}
        {step === 3 ? <Finish onDone={onDone} onBack={prev} /> : null}
      </Box>
    </Box>
  );
}

function CoreStep({
  results, onRescan, onNext, onQuit,
}: {
  results: CheckResult[] | undefined;
  onRescan: () => void;
  onNext: () => void;
  onQuit: () => void;
}) {
  const svc = useServices();
  const [busy, setBusy] = useState<string>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();

  if (!results) return <Text dimColor>checking startup and core feature requirements…</Text>;
  const core = results.filter((r) => CORE_IDS.has(r.id));
  const blockers = blockingFailures(core);
  const actions = coreActions(core);
  const coreWarn = core.some((r) => (r.id === "gh" || r.id === "tailscale") && r.status !== "ok");

  type Item = { kind: "next" | "rescan" | "quit"; label: string } | { kind: "action"; action: SetupAction; label: string };
  const items: Item[] = [
    ...(blockers.length === 0 ? [{ kind: "next" as const, label: coreWarn ? "Continue anyway" : "Continue" }] : []),
    ...actions.map((action) => ({ kind: "action" as const, action, label: action.label })),
    { kind: "rescan" as const, label: "Check again" },
    { kind: "quit" as const, label: "Quit" },
  ];

  return (
    <Box flexDirection="column">
      {core.flatMap((r, i) => formatCheck(r).map((l, j) => (
        <Text key={`${i}-${j}`} color={r.status === "ok" ? "green" : r.status === "missing" && r.required ? "red" : "yellow"}>
          {l}
        </Text>
      )))}
      {blockers.length > 0 ? <Note ok={false}>Required to start: fix {blockers.map((b) => b.label).join(", ")}.</Note> : null}
      <Box marginTop={1}>
        {busy ? <Text dimColor>{busy}…</Text> : (
          <Pick
            items={items}
            render={(it, sel) => <Text bold={sel}>{it.label}</Text>}
            onSelect={async (it) => {
              setMsg(undefined);
              if (it.kind === "next") return onNext();
              if (it.kind === "quit") return onQuit();
              if (it.kind === "rescan") return onRescan();
              if (it.kind !== "action") return;
              setBusy(it.action.label.split(" (")[0]);
              const r = await runSetupAction(
                svc.ctx,
                it.action,
                svc.runInteractive ?? (async () => ({ ok: false, message: "interactive login unavailable" })),
              );
              setBusy(undefined);
              setMsg({ ok: r.ok, text: r.message });
              if (r.ok) onRescan();
            }}
            onCancel={onQuit}
          />
        )}
      </Box>
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>→/Enter select · ←/Esc quit</Hint>
    </Box>
  );
}

function OptionalClisStep({
  results, onRescan, onNext, onBack,
}: {
  results: CheckResult[] | undefined;
  onRescan: () => void;
  onNext: () => void;
  onBack: () => void;
}) {
  const svc = useServices();
  const [busy, setBusy] = useState<string>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();

  if (!results) return <Text dimColor>checking optional agent apps…</Text>;
  const clis = results.filter((r) => CLI_IDS.has(r.id));
  const skillsOk = missingSkills().length === 0;
  const actions = optionalCliActions(clis, svc.ctx.paths.userHome);

  type Item = { kind: "next" | "rescan" | "back"; label: string } | { kind: "action"; action: SetupAction; label: string };
  const items: Item[] = [
    { kind: "next", label: "Continue / Skip optional tools" },
    ...actions.map((action) => ({ kind: "action" as const, action, label: action.label })),
    { kind: "rescan", label: "Check again" },
    { kind: "back", label: "Back" },
  ];

  return (
    <Box flexDirection="column">
      <Text dimColor>Optional: the Claude app, the ChatGPT app (for Codex) and the Antigravity app, then their CLIs, and agent-kit skills. Skip for now if you like.</Text>
      <Text dimColor>Antigravity still needs its agy CLI for sign-in and usage.</Text>
      <Box marginTop={1} flexDirection="column">
        {clis.flatMap((r, i) => formatCheck(r).map((l, j) => (
          <Text key={`${i}-${j}`} color={r.status === "ok" ? "green" : "yellow"}>{l}</Text>
        )))}
        <Text color={skillsOk ? "green" : "yellow"}>
          {skillsOk ? "[ ok ]" : "[miss]"} {"agent-kit".padEnd(12)} {skillsOk ? "ready in ~/.agents/skills" : "not installed (optional)"}
        </Text>
      </Box>
      <Box marginTop={1}>
        {busy ? <Text dimColor>{busy}…</Text> : (
          <Pick
            items={items}
            height={10}
            render={(it, sel) => <Text bold={sel}>{it.label}</Text>}
            onSelect={async (it) => {
              setMsg(undefined);
              if (it.kind === "next") return onNext();
              if (it.kind === "back") return onBack();
              if (it.kind === "rescan") return onRescan();
              if (it.kind !== "action") return;
              setBusy(it.action.label.split(" (")[0]);
              const r = await runSetupAction(
                svc.ctx,
                it.action,
                svc.runInteractive ?? (async () => ({ ok: false, message: "interactive login unavailable" })),
              );
              setBusy(undefined);
              setMsg({ ok: r.ok, text: r.message });
              if (r.ok) onRescan();
            }}
            onCancel={onBack}
          />
        )}
      </Box>
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>→/Enter select · ←/Esc back</Hint>
    </Box>
  );
}

function Folders({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const { ctx } = useServices();
  const { paths } = ctx;
  useEffect(() => {
    for (const dir of [paths.root, paths.data, paths.logs, paths.workspaces]) mkdirSync(dir, { recursive: true });
  }, [paths]);
  return (
    <Box flexDirection="column">
      <Text>{paths.root}  <Text dimColor>(state database, pairing tokens, logs)</Text></Text>
      <Text>{paths.workspaces}  <Text dimColor>(Workspace Home for cloned & new repos)</Text></Text>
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
    void tailnetStep(ctx.runner, portOf(ctx)).then(setTail);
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
