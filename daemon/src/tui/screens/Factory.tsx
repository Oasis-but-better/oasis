// Factory: manage AFK Sandcastle loops, sandboxes, open GitHub issues, parallel runs, reviews, and PR merges.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { workspaceCommand } from "../../cli/wsStore.ts";
import type { FactoryPhase, FactoryRun, FactorySandbox } from "../../contract/index.ts";
import { factoryData, repoOpenIssues, useLoad } from "../data.ts";
import { runJob, useServices, useSticky } from "../services.ts";
import { ACCENT, Choose, Dim, Legend, Title, useKeys, useScreenSize, useSelection } from "../ui.tsx";

const SANDBOXES: FactorySandbox[] = ["seatbelt", "docker", "no-sandbox"];

const PHASE_COLOR: Record<FactoryPhase, string> = {
  queued: "gray",
  planning: ACCENT,
  implementing: "yellow",
  reviewing: "magenta",
  pr_open: "blue",
  merging: ACCENT,
  done: "green",
  failed: "red",
};

function nextOf<T>(list: readonly T[], cur: T): T {
  const i = list.indexOf(cur);
  return list[(i + 1) % list.length]!;
}

function fit(text: string, max: number): string {
  if (max <= 1 || text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function Factory() {
  const svc = useServices();
  const { cols } = useScreenSize();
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
  const split = cols >= 92 && issues.length > 0;
  const runCols = split ? Math.floor(cols * 0.58) : cols;
  const issueCols = split ? cols - runCols - 2 : cols;

  return (
    <Box flexDirection="column">
      <Title>Factory (AFK Sandcastle)</Title>
      {load.error ? <Text color="red" wrap="truncate">{load.error}</Text> : null}
      <Box flexDirection="column" borderStyle="round" borderColor={loopState?.running ? ACCENT : "gray"} paddingX={1}>
        <Text wrap="truncate">
          <Text bold>Target: </Text>
          <Text>{fit(targetText, Math.max(16, cols - 14))}</Text>
          {targets.length > 1 ? <Dim>  (Enter switch)</Dim> : null}
        </Text>
        <Text wrap="truncate">
          <Text bold>Status: </Text>
          <Text color={loopState?.running ? "green" : "gray"}>{statusText}</Text>
          {loopState?.last_error ? <Text color="red">  {fit(loopState.last_error, 40)}</Text> : null}
        </Text>
        <Text wrap="truncate">
          <Text bold>Config: </Text>
          <Text>sandbox={sandbox}  concurrency={concurrency}  auto-merge={autoMerge ? "on" : "off"}</Text>
        </Text>
      </Box>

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

      <Box marginTop={1} flexDirection={split ? "row" : "column"}>
        <Box flexDirection="column" width={split ? runCols : undefined} marginRight={split ? 2 : 0}>
          <Text bold>Runs ({runs.length})</Text>
          {runs.length === 0 ? (
            <Dim>No factory runs yet. Press s to start the AFK loop.</Dim>
          ) : (
            runs.map((r, i) => {
              const cur = i === at;
              const pr = r.pr_number ? ` PR #${r.pr_number}` : "";
              const err = r.error ? ` — ${r.error}` : "";
              const line = `#${r.issue_number} [${r.phase}] ${r.branch}${pr} — ${r.issue_title}${err}`;
              return (
                <Text key={r.id} inverse={cur} wrap="truncate" color={cur ? undefined : PHASE_COLOR[r.phase]}>
                  {cur ? "> " : "  "}{fit(line, Math.max(20, runCols - 3))}
                </Text>
              );
            })
          )}
        </Box>

        {issues.length > 0 ? (
          <Box marginTop={split ? 0 : 1} flexDirection="column" width={split ? issueCols : undefined}>
            <Text bold>Open Issues ({issues.length})</Text>
            {issues.slice(0, 8).map((iss) => (
              <Text key={iss.number} wrap="truncate">
                {"  "}<Text color={ACCENT}>#{iss.number}</Text>  {fit(iss.title, Math.max(16, issueCols - 10))}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>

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
