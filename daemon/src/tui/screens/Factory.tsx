// Factory: manage AFK Sandcastle loops, sandboxes, open GitHub issues, parallel runs, reviews, and PR merges.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { workspaceCommand } from "../../cli/wsStore.ts";
import type { FactoryRun, FactorySandbox } from "../../contract/index.ts";
import { factoryData, repoOpenIssues, useLoad } from "../data.ts";
import { runJob, useServices, useSticky } from "../services.ts";
import { Choose, Dim, Legend, Title, useKeys, useSelection } from "../ui.tsx";

const SANDBOXES: FactorySandbox[] = ["seatbelt", "docker", "no-sandbox"];

function nextOf<T>(list: readonly T[], cur: T): T {
  const i = list.indexOf(cur);
  return list[(i + 1) % list.length]!;
}

export function Factory() {
  const svc = useServices();
  const load = useLoad(() => factoryData(svc.ctx));
  const data = load.data;
  const targets = (data?.workspaces ?? []).flatMap((w) =>
    w.repos.filter((r) => r.id.includes("/") && !r.id.startsWith("local/")).map((r) => ({ ws: w, repo: r })),
  );
  const [targetIdx, setTargetIdx] = useSticky("factory.target", () => 0);
  const [sandbox, setSandbox] = useSticky<FactorySandbox>("factory.sandbox", () => "seatbelt");
  const [autoMerge, setAutoMerge] = useSticky("factory.autoMerge", () => true);
  const [concurrency, setConcurrency] = useSticky("factory.concurrency", () => 2);
  const [picking, setPicking] = useState(false);
  const [issues, setIssues] = useState<{ number: number; title: string }[]>([]);

  const target = targets[Math.min(targetIdx, Math.max(0, targets.length - 1))];
  const loopState = target
    ? data?.states.find((s) => s.workspace === target.ws.id && s.repo === target.repo.id)
    : undefined;
  const runs = (data?.runs ?? []).filter((r) => !target || (r.workspace === target.ws.id && r.repo === target.repo.id));
  const [at] = useSelection(runs.length);
  const selectedRun: FactoryRun | undefined = runs[at];

  const refreshIssues = () => {
    if (!target) return;
    void runJob(svc, `Load issues for ${target.repo.id}`, async (ctx) => {
      const list = await repoOpenIssues(ctx, target.repo.id, target.repo.path);
      setIssues(list);
      ctx.io.say(`${target.repo.id}: ${list.length} open issue(s)`);
      return true;
    });
  };

  useEffect(() => {
    if (!data?.daemonUp || !loopState?.running) return;
    const t = setInterval(() => load.reload(), 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.daemonUp, loopState?.running]);

  const toggleLoop = () => {
    if (!target) return;
    const stop = loopState?.running === true;
    void runJob(svc, stop ? `Stop factory (${target.repo.id})` : `Start factory (${target.repo.id})`, async (ctx) => {
      const res = stop
        ? await workspaceCommand(ctx, "factory.stop", { workspace: target.ws.id, repo: target.repo.id })
        : await workspaceCommand(ctx, "factory.start", {
            workspace: target.ws.id,
            repo: target.repo.id,
            sandbox,
            max_concurrency: concurrency,
            auto_merge: autoMerge,
          });
      ctx.io.say(res.ok ? (stop ? `stopped ${target.repo.id}` : `started ${target.repo.id} (${sandbox})`) : (res.error ?? "failed"));
      return res.ok;
    });
  };

  const actRun = (kind: "retry" | "merge", r: FactoryRun) => {
    void runJob(svc, `${kind === "merge" ? "Merge PR" : "Retry"} #${r.issue_number}`, async (ctx) => {
      const res = await workspaceCommand(ctx, kind === "merge" ? "factory.merge" : "factory.retry", { id: r.id });
      ctx.io.say(res.ok ? `${kind} ok: #${r.issue_number}` : (res.error ?? `${kind} failed`));
      return res.ok;
    });
  };

  useKeys((input, key) => {
    if (picking) return;
    if (input === "u") return load.reload();
    if (input === "b") return setSandbox((s) => nextOf(SANDBOXES, s));
    if (input === "a") return setAutoMerge((v) => !v);
    if (input === "c") return setConcurrency((n) => (n % 4) + 1);
    if (key.return && targets.length > 0) return setPicking(true);
    if (input === "s") return toggleLoop();
    if (input === "r") return refreshIssues();
    if (input === "m" && selectedRun?.phase === "pr_open") return actRun("merge", selectedRun);
    if (input === "x" && selectedRun?.phase === "failed") return actRun("retry", selectedRun);
  });

  const targetText = target ? `${target.ws.name} / ${target.repo.id}` : "(no GitHub repo workspace)";
  const statusText = !data?.daemonUp
    ? "daemon stopped (start with: oasis start)"
    : loopState?.running
      ? `RUNNING · ${loopState.phase} (iter ${loopState.iteration})`
      : "idle";

  return (
    <Box flexDirection="column">
      <Title>Factory (AFK Sandcastle)</Title>
      {load.error ? <Text color="red">{load.error}</Text> : null}
      <Text>
        <Text bold>Target: </Text>
        <Text>{targetText}</Text>
        {targets.length > 1 ? <Dim>  (Enter to switch)</Dim> : null}
      </Text>
      <Text>
        <Text bold>Status: </Text>
        <Text color={loopState?.running ? "green" : "gray"}>{statusText}</Text>
        {loopState?.last_error ? <Text color="red">  {loopState.last_error}</Text> : null}
      </Text>
      <Text>
        <Text bold>Config: </Text>
        <Text>sandbox={sandbox}  concurrency={concurrency}  auto-merge={autoMerge ? "on" : "off"}</Text>
      </Text>

      {picking ? (
        <Choose
          title="Pick target repo"
          items={targets.map((t, i) => ({ label: `${t.ws.name} / ${t.repo.id}`, value: i }))}
          label={(item) => item.label}
          onPick={(item) => {
            setTargetIdx(item.value);
            setPicking(false);
          }}
          onCancel={() => setPicking(false)}
        />
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <Text bold>Runs ({runs.length})</Text>
        {runs.length === 0 ? (
          <Dim>No factory runs yet. Press s to start the AFK loop.</Dim>
        ) : (
          runs.map((r, i) => {
            const cur = i === at;
            const pr = r.pr_number ? ` PR #${r.pr_number}` : "";
            const err = r.error ? ` — ${r.error}` : "";
            return (
              <Text key={r.id} inverse={cur}>
                {cur ? "> " : "  "}#{r.issue_number} [{r.phase}] {r.branch}{pr} — {r.issue_title}{err}
              </Text>
            );
          })
        )}
      </Box>

      {issues.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Open Issues ({issues.length})</Text>
          {issues.slice(0, 8).map((iss) => (
            <Text key={iss.number}>  #{iss.number}  {iss.title}</Text>
          ))}
        </Box>
      ) : null}

      <Legend
        keys={[
          ["s", loopState?.running ? "stop" : "start"],
          ["b", "sandbox"],
          ["c", "conc"],
          ["a", "auto-merge"],
          ["r", "issues"],
          ...(selectedRun?.phase === "pr_open" ? [["m", "merge PR"] as [string, string]] : []),
          ...(selectedRun?.phase === "failed" ? [["x", "retry"] as [string, string]] : []),
          ["u", "refresh"],
        ]}
      />
    </Box>
  );
}
