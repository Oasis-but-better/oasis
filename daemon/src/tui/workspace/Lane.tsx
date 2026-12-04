// Workspace lane: one workspace with sub-tabs Repos, Git, Files, Terminal, Agents.
// Keys: Tab / Shift+Tab or ←/→ switch tabs, ↑/↓ move, Enter open, Esc back. A tab that needs ←/→ (repo detail, pager) locks switching.

import { Box, Text, useInput } from "ink";
import { useEffect, useReducer, useState } from "react";
import { DEFAULT_PREAPPROVED, INBOX_AGENTS, type Preapproved, type Workspace, type WorkspaceAgents } from "../../contract/index.ts";
import type { DaemonClient } from "../client.ts";
import { agentEnabled, agentName } from "../inboxUtil.ts";
import { Hint } from "../ui.tsx";
import { FilesTab } from "./FilesTab.tsx";
import { GitTab } from "./GitTab.tsx";
import { BranchView, RepoDetailView } from "./RepoDetail.tsx";

export const TABS = ["Repos", "Git", "Files", "Terminal", "Agents"] as const;

export interface TabProps {
  client: DaemonClient;
  workspace: Workspace;
  /** Ask the lane to stop (true) or resume (false) switching tabs with the arrow keys. */
  lock: (on: boolean) => void;
}

/** Re-render when the daemon sends a frame. */
export function useRerender(client: DaemonClient): void {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => client.subscribe(tick), [client]);
}

/** A cursor over `len` rows, moved with ↑/↓. */
export function useCursor(len: number, active = true): [number, (n: number) => void] {
  const [at, setAt] = useState(0);
  useInput((_i, key) => {
    if (key.upArrow) setAt((a) => Math.max(0, Math.min(a, len - 1) - 1));
    if (key.downArrow) setAt((a) => Math.min(Math.max(0, len - 1), a + 1));
  }, { isActive: active });
  return [Math.min(at, Math.max(0, len - 1)), setAt];
}

export function WorkspaceLane({ client, workspace, onBack }: { client: DaemonClient; workspace: Workspace; onBack?: () => void }) {
  const [tab, setTab] = useState(0);
  const [locked, setLocked] = useState(false);
  useRerender(client);
  useInput((_input, key) => {
    if (key.tab) setTab((t) => (t + (key.shift ? TABS.length - 1 : 1)) % TABS.length);
    else if (key.rightArrow) setTab((t) => (t + 1) % TABS.length);
    else if (key.leftArrow) setTab((t) => (t + TABS.length - 1) % TABS.length);
    else if (key.escape) onBack?.();
  }, { isActive: !locked });
  const props: TabProps = { client, workspace, lock: setLocked };
  const name = TABS[tab]!;
  return (
    <Box flexDirection="column">
      <Text bold>{workspace.name}{workspace.archived ? " (archived)" : ""}</Text>
      <Box marginY={1}>
        {TABS.map((t, i) => (
          <Box key={t} marginRight={2}>
            <Text bold={i === tab} inverse={i === tab} dimColor={i !== tab}>{` ${t} `}</Text>
          </Box>
        ))}
      </Box>
      {/* key: a fresh tab state per tab, so a locked tab never leaks its lock */}
      {name === "Repos" ? <ReposTab key={name} {...props} /> : null}
      {name === "Git" ? <GitTab key={name} {...props} /> : null}
      {name === "Files" ? <FilesTab key={name} {...props} /> : null}
      {name === "Terminal" ? <TerminalTab key={name} {...props} /> : null}
      {name === "Agents" ? <AgentsTab key={name} {...props} /> : null}
      {locked ? null : <Hint>←/→ or Tab switch tab · ↑/↓ move · Enter open · Esc back</Hint>}
    </Box>
  );
}

function ReposTab({ client, workspace, lock }: TabProps) {
  const [mode, setMode] = useState<{ m: "list" } | { m: "detail" | "branch"; repo: string }>({ m: "list" });
  const repos = workspace.repos;
  const [at] = useCursor(repos.length, mode.m === "list");
  useEffect(() => {
    for (const r of repos) void client.command("repo.overview", { workspace: workspace.id, repo: r.id });
  }, [client, workspace.id, repos.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    lock(mode.m !== "list");
    return () => lock(false);
  }, [mode.m, lock]);
  useInput((input, key) => {
    const r = repos[at];
    if (key.return && r) setMode({ m: "detail", repo: r.id });
    if (input === "r") for (const x of repos) void client.command("repo.overview", { workspace: workspace.id, repo: x.id, fresh: true });
  }, { isActive: mode.m === "list" });

  if (mode.m === "detail") {
    return (
      <RepoDetailView
        client={client}
        workspaceId={workspace.id}
        repoId={mode.repo}
        onSwitchBranch={() => setMode({ m: "branch", repo: mode.repo })}
        onBack={() => setMode({ m: "list" })}
      />
    );
  }
  if (mode.m === "branch") {
    const back = () => setMode({ m: "detail", repo: mode.repo });
    return <BranchView client={client} workspaceId={workspace.id} repoId={mode.repo} onDone={back} onCancel={back} />;
  }
  if (repos.length === 0) return <Text dimColor>No repos in this workspace.</Text>;
  const sel = repos[at];
  const selOv = sel ? client.state.repoOverviews[`${workspace.id}|${sel.id}`] : undefined;
  return (
    <Box flexDirection="column">
      {repos.map((r, i) => {
        const ov = client.state.repoOverviews[`${workspace.id}|${r.id}`];
        const dirty = ov ? ov.status.staged + ov.status.unstaged + ov.status.untracked + ov.status.conflicted : 0;
        return (
          <Box key={r.id}>
            <Text color={i === at ? "cyan" : undefined}>{i === at ? "> " : "  "}</Text>
            <Text bold={i === at}>{r.id}</Text>
            {ov ? (
              <Text dimColor>
                {` · ${ov.status.branch}`}
                {` · ${dirty} changed`}
                {` · ↑${ov.status.ahead} ↓${ov.status.behind}`}
                {ov.counts ? ` · ${ov.counts.open} open PRs` : ""}
              </Text>
            ) : <Text dimColor> · reading (git, GitHub)…</Text>}
          </Box>
        );
      })}
      {selOv && selOv.prs.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>Open PRs in {sel?.id}</Text>
          {selOv.prs.slice(0, 5).map((p) => <Text key={p.number}>  #{p.number} {p.title} <Text dimColor>{p.author}{p.draft ? " · draft" : ""}</Text></Text>)}
        </Box>
      ) : null}
      {selOv?.github_error ? <Text dimColor>GitHub: {selOv.github_error}</Text> : null}
      <Hint>Enter repo actions (Fetch, Pull, Switch branch) · r refresh</Hint>
    </Box>
  );
}

function TerminalTab({ workspace }: TabProps) {
  return (
    <Box flexDirection="column">
      <Text>Open a shell here: <Text bold>cd {JSON.stringify(workspace.folder)}</Text></Text>
      <Text dimColor>No embedded terminal. The iPhone terminal opens a shell in this folder.</Text>
    </Box>
  );
}

/** Which agents can be tagged in this workspace's inbox, and the two pre-approved switches. Sends `workspace.update`. */
function AgentsTab({ client, workspace }: TabProps) {
  const [error, setError] = useState<string>();
  const pre = { ...DEFAULT_PREAPPROVED, ...workspace.preapproved };
  type Row = { label: string; on: boolean; apply: () => ReturnType<DaemonClient["command"]> };
  const update = (extra: { agents?: WorkspaceAgents; preapproved?: Preapproved }) => client.command("workspace.update", { workspace: workspace.id, ...extra });
  const rows: Row[] = [
    ...INBOX_AGENTS.map((a): Row => {
      const on = agentEnabled(client, workspace, a);
      return { label: `@${agentName(a)}`, on, apply: () => update({ agents: { ...workspace.agents, [a]: { enabled: !on } } }) };
    }),
    { label: "Run the repo checks before replying", on: pre.checks, apply: () => update({ preapproved: { ...pre, checks: !pre.checks } }) },
    { label: "Push a branch and open a PR", on: pre.push_pr, apply: () => update({ preapproved: { ...pre, push_pr: !pre.push_pr } }) },
  ];
  const [at] = useCursor(rows.length);
  useInput((input, key) => {
    if (key.return || input === " ") void rows[at]?.apply().then((a) => setError(a.ok ? undefined : a.error ?? "update failed"));
  });
  return (
    <Box flexDirection="column">
      <Text dimColor>Agents you can tag in this inbox</Text>
      {rows.map((r, i) => (
        <Box key={r.label} flexDirection="column" marginTop={i === INBOX_AGENTS.length ? 1 : 0}>
          {i === INBOX_AGENTS.length ? <Text dimColor>Pre-approved (instructions in the agent's brief, not enforced)</Text> : null}
          <Text>
            <Text color={i === at ? "cyan" : undefined}>{i === at ? "> " : "  "}</Text>
            <Text bold={i === at}>[{r.on ? "x" : " "}] {r.label}</Text>
          </Text>
        </Box>
      ))}
      {error ? <Text color="red">{error}</Text> : null}
      <Hint>↑/↓ move · Enter or Space toggle</Hint>
    </Box>
  );
}
