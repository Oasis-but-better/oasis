// Setup: the `oasis setup` steps as a checklist. Each step runs on its own, or all in order.
// Sign-ins are the owner's: the screen shows the login command and never signs in.

import { Box, Text } from "ink";
import type { CheckResult } from "../../cli/checks.ts";
import { SETUP_STEPS, type SetupRun } from "../../cli/setup.ts";
import { runJob, useServices, useSticky } from "../services.ts";
import { Dim, Legend, Mark, Rows, Title, useKeys, useSelection, type Status } from "../ui.tsx";

type StepState = Record<string, Status>;

/** Sign-ins the checks found missing, with the command the owner runs. */
export const signIns = (results: readonly CheckResult[] | undefined): { label: string; hint: string }[] =>
  (results ?? []).filter((r) => r.status === "warn" && r.hint && /sign in|login|Run: agy/i.test(r.hint)).map((r) => ({ label: r.label, hint: r.hint! }));

export function Setup() {
  const svc = useServices();
  const [run] = useSticky<{ current: SetupRun }>("setup.run", () => ({ current: {} }));
  const [state, setState] = useSticky<StepState>("setup.state", () => ({}));
  // One row per step, then "Run all steps".
  const [at] = useSelection(SETUP_STEPS.length + 1);
  const mark = (id: string, s: Status) => setState((x) => ({ ...x, [id]: s }));

  const runSteps = (from: number, only: boolean) =>
    void runJob(svc, only ? `Setup: ${SETUP_STEPS[from]!.title}` : "Setup: all steps", async (ctx) => {
      for (let i = from; i < (only ? from + 1 : SETUP_STEPS.length); i++) {
        const step = SETUP_STEPS[i]!;
        mark(step.id, "run");
        ctx.io.say(`${i + 1}/${SETUP_STEPS.length}  ${step.title}`);
        const ok = await step.run(ctx, run.current).catch((e: unknown) => (ctx.io.say(`error: ${(e as Error).message}`), false));
        mark(step.id, ok ? "ok" : "fail");
        if (!ok) return false;
      }
      if (!only) ctx.io.say("Done. Pair your iPhone on the Pairing screen. Check any time on the Overview.");
      return true;
    });

  useKeys((input, key) => {
    if (key.return) at < SETUP_STEPS.length ? runSteps(at, true) : runSteps(0, false);
    if (input === "a") runSteps(0, false);
  });

  const done = SETUP_STEPS.filter((s) => state[s.id] === "ok").length;
  const pending = signIns(run.current.results);
  return (
    <Box flexDirection="column">
      <Title>Setup</Title>
      <Dim>{`${done} of ${SETUP_STEPS.length} steps done in this session. Every step checks first; safe to rerun.`}</Dim>
      <Box marginTop={1}>
        <Rows
          items={[...SETUP_STEPS, undefined]}
          at={at}
          empty=""
          render={(s, sel) =>
            s ? (
              <Text bold={sel}>
                <Mark s={state[s.id] ?? "off"} /> {SETUP_STEPS.indexOf(s) + 1}. {s.title}
              </Text>
            ) : (
              <Text bold={sel}>Run all steps</Text>
            )
          }
        />
      </Box>
      {pending.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>Sign in yourself</Text>
          {pending.map((p) => (
            <Text key={p.label}>
              {p.label.padEnd(13)}
              <Dim>{p.hint}</Dim>
            </Text>
          ))}
        </Box>
      ) : null}
      <Legend keys={[["Enter", "run step"], ["a", "run all"]]} />
    </Box>
  );
}
