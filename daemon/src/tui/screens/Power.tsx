// Power: the profile and its rules, the live state (`oasis power status`), set a profile or one rule,
// and install or remove the root job. Install and uninstall need sudo: the TUI steps aside and runs them in the plain terminal.

import { Box, Text } from "ink";
import { useState } from "react";
import type { CliContext } from "../../cli/context.ts";
import { runCli } from "../../cli/main.ts";
import { powerStatusLines, PROFILES, type Profile } from "../../cli/power.ts";
import { cliEntry } from "../../cli/slots.ts";
import { powerInfo, useLoad } from "../data.ts";
import { runCommand, runJob, useServices } from "../services.ts";
import { ActionList, Choose, Dim, Legend, TextField, Title, useKeys, type Action } from "../ui.tsx";

const ABOUT: Record<Profile, string> = { server: "awake on power", laptop: "macOS defaults", always: "never sleeps" };

/** `sudo oasis power <sub>` as argv for the plain terminal; a temp OASIS_HOME (dev, tests) rides along, since sudo drops the environment. */
export function sudoArgv(ctx: CliContext, sub: "install" | "uninstall"): string[] {
  const keep = (["OASIS_HOME", "OASIS_USER_HOME"] as const).filter((k) => ctx.env[k]).map((k) => `${k}=${ctx.env[k]}`);
  return [...(keep.length > 0 ? ["env", ...keep] : []), ctx.nodePath, cliEntry(ctx), "power", sub];
}

export function Power() {
  const svc = useServices();
  const info = useLoad(() => powerInfo(svc.ctx));
  const status = useLoad(() => powerStatusLines(svc.ctx));
  const [mode, setMode] = useState<"list" | "profile" | "rule">("list");
  const p = info.data;

  const sudo = (sub: "install" | "uninstall") =>
    void runJob(svc, `Power ${sub} (sudo)`, async (ctx) => {
      if (sub === "uninstall" && !(await ctx.io.confirm("Remove the root power job and let the Mac sleep again?", false))) return (ctx.io.say("nothing removed"), true);
      ctx.io.say(`sudo oasis power ${sub}: running in the terminal`);
      const r = await svc.suspend("sudo", sudoArgv(ctx, sub));
      ctx.io.say(r.message);
      return r.ok;
    });

  const refresh = () => (info.reload(), status.reload());
  const actions: Action[] = [
    { label: "Set profile", run: () => setMode("profile") },
    { label: "Edit rule", run: () => setMode("rule") },
    { label: "Install (sudo)", run: () => sudo("install") },
    { label: "Uninstall (sudo)", run: () => sudo("uninstall") },
    { label: "Refresh", run: refresh },
  ];
  useKeys((input) => {
    if (mode !== "list") return;
    if (input === "p") setMode("profile");
    if (input === "e") setMode("rule");
    if (input === "i") sudo("install");
    if (input === "x") sudo("uninstall");
    if (input === "u") refresh();
  });

  const src = (name: "power" | "battery") => {
    if (!p) return null;
    const s = p.policy[name];
    return (
      <Text>
        {name.padEnd(9)}
        <Dim>lid open </Dim>
        {s.lidOpen.padEnd(8)}
        <Dim>lid closed </Dim>
        {s.lidClosed.padEnd(8)}
        <Dim>display </Dim>
        {`${s.displaySleepMin} min`}
        {name === "battery" ? <Text><Dim>   floor </Dim>{`${p.policy.battery.floorPercent}%`}</Text> : null}
      </Text>
    );
  };

  return (
    <Box flexDirection="column">
      <Title>Power</Title>
      {p ? (
        <Box flexDirection="column">
          <Text>
            <Dim>{"Profile  "}</Dim>
            <Text bold>{p.profile}</Text>
            <Dim>{p.profile !== "custom" ? `  ${ABOUT[p.profile]}` : ""}{p.saved ? "" : "  (default for a " + p.kind + ", not saved)"}</Dim>
          </Text>
          {src("power")}
          {p.kind === "laptop" ? src("battery") : null}
        </Box>
      ) : (
        <Dim>Reading the policy</Dim>
      )}
      {mode === "list" ? (
        <Box marginTop={1} flexDirection="column">
          <ActionList actions={actions} />
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        <Text bold>Now</Text>
        {(status.data ?? []).map((l) => (
          <Text key={l} wrap="wrap">
            {l}
          </Text>
        ))}
        {status.error ? <Text color="red">{status.error}</Text> : null}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {mode === "profile" ? (
          <Choose
            title="Set profile"
            items={PROFILES}
            label={(x) => `${x.padEnd(8)}${ABOUT[x]}`}
            onPick={(x) => {
              setMode("list");
              void runCommand(svc, `Power profile ${x}`, ["power", "set", x]);
            }}
            onCancel={() => setMode("list")}
          />
        ) : null}
        {mode === "rule" ? (
          <TextField
            label="Rule:"
            placeholder="battery floor 30 | power lid-closed awake | power display 15"
            onSubmit={(v) => {
              setMode("list");
              const args = v.trim().split(/\s+/).filter(Boolean);
              if (args.length > 0) void runJob(svc, `Power rule ${args.join(" ")}`, (ctx) => runCli(["power", "rule", ...args], ctx));
            }}
            onCancel={() => setMode("list")}
          />
        ) : null}
      </Box>
      {mode === "list" ? (
        <Box flexDirection="column">
          <Dim>Install applies the policy as root (sudo asks for your password in the terminal).</Dim>
          <Legend keys={[["p", "set profile"], ["e", "edit rule"], ["i", "install"], ["x", "uninstall"], ["u", "refresh"]]} />
        </Box>
      ) : null}
    </Box>
  );
}
