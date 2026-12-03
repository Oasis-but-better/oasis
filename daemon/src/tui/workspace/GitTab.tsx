// Git tab: commit log per repo with an ASCII graph. Reads `repo.graph` (paged by cursor).

import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import type { GraphCommit } from "../../contract/index.ts";
import { Hint } from "../ui.tsx";
import { asciiGraph, refLabel, relTime } from "./graph.ts";
import { useCursor, type TabProps } from "./Lane.tsx";

const HEIGHT = 14;

export function GitTab({ client, workspace }: TabProps) {
  const repos = workspace.repos;
  const [repoAt, setRepoAt] = useState(0);
  const repo = repos[repoAt];
  const [cursors, setCursors] = useState<string[]>(["0"]);
  const [err, setErr] = useState<string>();

  const load = async (cursor: string) => {
    if (!repo) return;
    const a = await client.command("repo.graph", { workspace: workspace.id, repo: repo.id, ...(cursor === "0" ? {} : { cursor }) });
    setErr(a.ok ? undefined : a.error ?? "failed");
  };
  useEffect(() => {
    setCursors(["0"]);
    void load("0");
  }, [repo?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const pages = repo ? cursors.map((c) => client.state.repoGraphs[`${workspace.id}|${repo.id}|${c}`]) : [];
  const commits: GraphCommit[] = pages.flatMap((p) => p?.commits ?? []);
  const next = pages[pages.length - 1]?.next_cursor;
  const [at] = useCursor(commits.length);
  useInput((input) => {
    if (input === "r" && repos.length > 1) setRepoAt((i) => (i + 1) % repos.length);
    if (input === "m" && next && !cursors.includes(next)) {
      setCursors((c) => [...c, next]);
      void load(next);
    }
  });

  if (!repo) return <Text dimColor>No repos in this workspace.</Text>;
  const graph = asciiGraph(commits);
  const gw = Math.max(1, ...graph.map((g) => g.length));
  const top = Math.max(0, Math.min(at - Math.floor(HEIGHT / 2), commits.length - HEIGHT));
  return (
    <Box flexDirection="column">
      <Text>{repo.id} <Text dimColor>{repos.length > 1 ? `(${repoAt + 1}/${repos.length}) ` : ""}{commits.length} commits</Text></Text>
      {err ? <Text color="red">{err}</Text> : null}
      {commits.length === 0 && !err ? <Text dimColor>reading git log…</Text> : null}
      {commits.slice(top, top + HEIGHT).map((c, i) => {
        const idx = top + i;
        const labels = refLabel(c.refs);
        return (
          <Text key={c.sha} wrap="truncate-end">
            <Text color={idx === at ? "cyan" : undefined}>{idx === at ? "> " : "  "}</Text>
            <Text color="yellow">{(graph[idx] ?? "*").padEnd(gw)} </Text>
            <Text dimColor>{c.sha.slice(0, 7)} </Text>
            <Text bold={idx === at}>{c.subject}</Text>
            <Text dimColor> {c.author} {relTime(c.date)}</Text>
            {labels ? <Text color="green"> {labels}</Text> : null}
          </Text>
        );
      })}
      {top + HEIGHT < commits.length ? <Text dimColor>  … {commits.length - top - HEIGHT} more</Text> : null}
      <Hint>↑/↓ scroll{repos.length > 1 ? " · r next repo" : ""}{next ? " · m older commits" : ""}</Hint>
    </Box>
  );
}
