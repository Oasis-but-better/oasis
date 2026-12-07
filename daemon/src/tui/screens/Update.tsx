// Update: run `oasis update` step by step with each step's result, the daily schedule, and the build and slot in use.

import { Box, Text } from "ink";
import { parseArgs } from "../../cli/args.ts";
import { updateSteps } from "../../cli/updateCmd.ts";
import { updateInfo, useLoad } from "../data.ts";
import { runCommand, runJob, useServices, useSticky } from "../services.ts";
import { ActionList, Dim, Legend, Mark, Title, useKeys, type Action, type Status } from "../ui.tsx";

const STEP_NAMES = ["brew", "claude", "agy", "skills", "oasis"] as const;

export function Update() {
  const svc = useServices();
  const load = useLoad(() => updateInfo(svc.ctx));
  const [steps, setSteps] = useSticky<Record<string, { s: Status; message?: string }>>("update.steps", () => ({}));
  const info = load.data;

  const runUpdate = () =>
    void runJob(svc, "Update", async (ctx) => {
      // Reset only once this job runs: a refused second `u` keeps the marks of the first.
      setSteps({});
      let ok = true;
      for (const [name, run] of updateSteps(ctx, parseArgs(["update"]))) {
        setSteps((x) => ({ ...x, [name]: { s: "run" } }));
        ctx.io.say(`${name}: running`);
        const r = await run().catch((e: unknown) => ({ ok: false, message: `${name}: ${(e as Error).message}` }));
        ctx.io.say(r.message);
        setSteps((x) => ({ ...x, [name]: { s: r.ok ? "ok" : "fail", message: r.message } }));
        ok &&= r.ok;
      }
      return ok;
    });
  const schedule = () => info && void runCommand(svc, info.scheduled ? "Daily update off" : "Daily update on", ["update", "--schedule", info.scheduled ? "off" : "on"]);
  const actions: Action[] = [
    { label: "Run update", run: runUpdate },
    { label: info?.scheduled ? "Daily update off" : "Daily update on", run: schedule },
  ];
  useKeys((input) => {
    if (input === "u") runUpdate();
    if (input === "s") schedule();
  });

  return (
    <Box flexDirection="column">
      <Title>Update</Title>
      {info ? (
        <Box flexDirection="column">
          <Text>
            <Dim>{"Version     "}</Dim>
            {info.version}
          </Text>
          <Text>
            <Dim>{"Build       "}</Dim>
            {info.slots.commit ? `${info.slots.commit.slice(0, 7)}, slot ${info.live ?? "-"}` : "not from a slot (this install's own build)"}
            <Dim>{info.slots.updatedAt ? `  updated ${info.slots.updatedAt}` : ""}</Dim>
          </Text>
          <Text>
            <Dim>{"Schedule    "}</Dim>
            {info.scheduled ? `daily at 04:00${info.loaded ? "" : " (plist present, not loaded)"}` : "off"}
          </Text>
        </Box>
      ) : (
        <Dim>Reading</Dim>
      )}
      <Box marginTop={1} flexDirection="column">
        <ActionList actions={actions} />
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text bold>Steps</Text>
        {STEP_NAMES.map((n) => (
          <Text key={n} wrap="wrap">
            <Mark s={steps[n]?.s ?? "off"} /> {n.padEnd(8)}
            <Dim>{steps[n]?.message ?? ""}</Dim>
          </Text>
        ))}
      </Box>
      <Legend keys={[["u", "run update"], ["s", info?.scheduled ? "schedule off" : "schedule on"]]} />
    </Box>
  );
}
