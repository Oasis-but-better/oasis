// Files tab: browse the workspace folder (`fs.list`) and read a text file in a pager (`fs.read`, first chunk). Read-only.

import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import type { FsEntry } from "../../contract/index.ts";
import { Hint } from "../ui.tsx";
import { fmtSize } from "./graph.ts";
import { useCursor, type TabProps } from "./Lane.tsx";

const HEIGHT = 14;
const PAGE = 18;
const MARK: Record<NonNullable<FsEntry["git"]>, string> = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "?", conflicted: "U" };

export function FilesTab({ client, workspace, lock }: TabProps) {
  const [path, setPath] = useState("");
  const [open, setOpen] = useState<string>();
  const [err, setErr] = useState<string>();
  const dir = client.state.fsDirs[`${workspace.id}|${path}`];
  const entries = dir?.entries ?? [];
  const [at, setAt] = useCursor(entries.length, open === undefined);

  useEffect(() => {
    void client.command("fs.list", { workspace: workspace.id, path }).then((a) => setErr(a.ok ? undefined : a.error ?? "failed"));
  }, [client, workspace.id, path]);
  useEffect(() => {
    lock(open !== undefined);
    return () => lock(false);
  }, [open, lock]);

  const join = (name: string) => (path === "" ? name : `${path}/${name}`);
  useInput((input, key) => {
    const e = entries[at];
    if (key.return && e) {
      if (e.kind === "dir") {
        setPath(join(e.name));
        setAt(0);
      } else if (e.kind === "file") setOpen(join(e.name));
    }
    if ((key.backspace || key.delete || input === "h") && path !== "") {
      setPath(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
      setAt(0);
    }
  }, { isActive: open === undefined });

  if (open !== undefined) return <Pager client={client} workspaceId={workspace.id} path={open} onClose={() => setOpen(undefined)} />;
  const top = Math.max(0, Math.min(at - Math.floor(HEIGHT / 2), entries.length - HEIGHT));
  return (
    <Box flexDirection="column">
      <Text dimColor>{workspace.name}/{path}</Text>
      {err ? <Text color="red">{err}</Text> : null}
      {!dir && !err ? <Text dimColor>reading folder…</Text> : null}
      {dir && entries.length === 0 ? <Text dimColor>(empty)</Text> : null}
      {entries.slice(top, top + HEIGHT).map((e, i) => {
        const idx = top + i;
        return (
          <Box key={e.name}>
            <Text color={idx === at ? "cyan" : undefined}>{idx === at ? "> " : "  "}</Text>
            <Text bold={idx === at} color={e.kind === "dir" ? "blue" : undefined}>{e.name}{e.kind === "dir" ? "/" : ""}</Text>
            <Text dimColor>{e.kind === "file" ? ` ${fmtSize(e.size)}` : ""}</Text>
            {e.git ? <Text color="yellow"> {MARK[e.git]}</Text> : null}
          </Box>
        );
      })}
      {top + HEIGHT < entries.length ? <Text dimColor>  … {entries.length - top - HEIGHT} more</Text> : null}
      <Hint>Enter open{path !== "" ? " · h/Backspace up a folder" : ""}</Hint>
    </Box>
  );
}

function Pager({ client, workspaceId, path, onClose }: {
  client: TabProps["client"]; workspaceId: string; path: string; onClose: () => void;
}) {
  const [err, setErr] = useState<string>();
  const [top, setTop] = useState(0);
  const chunk = client.state.fsFiles[`${workspaceId}|${path}|0`];
  useEffect(() => {
    void client.command("fs.read", { workspace: workspaceId, path }).then((a) => setErr(a.ok ? undefined : a.error ?? "failed"));
  }, [client, workspaceId, path]);

  const bytes = chunk ? Buffer.from(chunk.data, "base64") : undefined;
  const binary = bytes?.includes(0) ?? false;
  const lines = bytes && !binary ? bytes.toString("utf8").replace(/\t/g, "  ").split("\n") : [];
  const max = Math.max(0, lines.length - PAGE);
  useInput((input, key) => {
    if (key.escape || key.leftArrow) return onClose();
    if (key.upArrow) setTop((t) => Math.max(0, t - 1));
    if (key.downArrow) setTop((t) => Math.min(max, t + 1));
    if (key.pageUp) setTop((t) => Math.max(0, t - PAGE));
    if (key.pageDown || input === " ") setTop((t) => Math.min(max, t + PAGE));
    if (input === "g") setTop(0);
    if (input === "G") setTop(max);
  });
  return (
    <Box flexDirection="column">
      <Text bold>{path} <Text dimColor>{chunk ? fmtSize(chunk.size) : ""}</Text></Text>
      {err ? <Text color="red">{err}</Text> : null}
      {!chunk && !err ? <Text dimColor>reading file…</Text> : null}
      {binary ? <Text dimColor>Binary file, not shown.</Text> : null}
      {lines.slice(top, top + PAGE).map((l, i) => <Text key={top + i} wrap="truncate-end"><Text dimColor>{String(top + i + 1).padStart(4)}  </Text>{l}</Text>)}
      {chunk?.next_offset !== undefined ? <Text dimColor>(showing the first {fmtSize(bytes?.length)} of the file)</Text> : null}
      <Hint>↑/↓ PgUp/PgDn Space scroll · g/G top/bottom · Esc/← close</Hint>
    </Box>
  );
}
