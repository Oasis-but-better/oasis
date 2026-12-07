// Workspaces: the list with each one's Claude and Antigravity hosts; new, rename, archive, remove.
// Every write is the CLI's own: `oasis workspace|hosts`, or `workspace.update|archive|restore` through the daemon when it runs.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { runCli } from "../../cli/main.ts";
import { workspaceCommand } from "../../cli/wsStore.ts";
import type { WorkspaceHostStatus } from "../../contract/index.ts";
import { useLoad, workspaceRows, type WorkspaceRow } from "../data.ts";
import { runCommand, runJob, useServices } from "../services.ts";
import { Choose, Dim, Legend, Rows, TextField, Title, useKeys, useScreenSize, useSelection } from "../ui.tsx";

type Kind = "github" | "create" | "folder";
/** Width of a host column: fits an 80-column terminal beside the nav. */
const COL = 18;
const NAME = 16;
const KINDS: { kind: Kind; label: string }[] = [
  { kind: "github", label: "Clone GitHub repos into a new folder" },
  { kind: "create", label: "Create a new GitHub repo" },
  { kind: "folder", label: "Add a folder on this Mac" },
];

type Mode =
  | { k: "list" }
  | { k: "kind" }
  | { k: "name"; kind: Kind }
  | { k: "source"; kind: Kind; name: string }
  | { k: "rename"; ws: WorkspaceRow }
  | { k: "actions"; ws: WorkspaceRow };

/** One host's state in a few words: off, on and running, or why it is down. */
export function hostWord(s: WorkspaceHostStatus["claude"] | WorkspaceHostStatus["agy"] | undefined, on: boolean | undefined): { text: string; color?: string; dim?: boolean } {
  if (!on) return { text: "off", dim: true };
  if (s?.running) return { text: "running", color: "green" };
  const err = s && "error" in s ? s.error : undefined;
  const short = err === "Workspace not trusted" ? "not trusted" : err === "Host not loaded" ? "not loaded" : err?.toLowerCase();
  return { text: short ? `on, ${short}` : "on, not running", color: "yellow" };
}

const HostCell = ({ s, on }: { s: Parameters<typeof hostWord>[0]; on: boolean | undefined }) => {
  const w = hostWord(s, on);
  return (
    <Text {...(w.color ? { color: w.color } : {})} dimColor={w.dim === true}>
      {w.text.padEnd(COL).slice(0, COL)}
    </Text>
  );
};

export function Workspaces() {
  const svc = useServices();
  const size = useScreenSize();
  const load = useLoad(() => workspaceRows(svc.ctx));
  const rows = load.data?.rows ?? [];
  // One row per workspace, then "New workspace" and "Refresh".
  const [at] = useSelection(rows.length + 2);
  const [mode, setMode] = useState<Mode>({ k: "list" });
  const ws = rows[at];
  // The workspace a Choose is about, looked up live: a reload can rename or remove it while the Choose is open.
  const acting = mode.k === "actions" ? rows.find((r) => r.id === mode.ws.id) : undefined;
  const list = () => setMode({ k: "list" });

  const toggleHost = (w: WorkspaceRow, which: "claude" | "agy") => {
    const on = !w.hosts?.[which];
    void runCommand(svc, `${w.name}: ${which === "claude" ? "Claude" : "Antigravity"} host ${on ? "on" : "off"}`, ["hosts", on ? "enable" : "disable", which, "--workspace", w.id]);
  };
  const archive = (w: WorkspaceRow) => {
    const cmd = w.archived ? "workspace.restore" : "workspace.archive";
    void runJob(svc, `${w.archived ? "Restore" : "Archive"} ${w.name}`, async (ctx) => {
      const r = await workspaceCommand(ctx, cmd, { workspace: w.id });
      ctx.io.say(r.ok ? `${w.id}: ${w.archived ? "restored" : "archived"}` : (r.error ?? `${cmd} failed`));
      return r.ok;
    });
  };
  const remove = (w: WorkspaceRow) =>
    void runJob(svc, `Remove ${w.name}`, async (ctx) => {
      if (await ctx.io.confirm(`Move ${w.folder} to the Trash and forget ${w.id}?`, false)) return runCli(["workspace", "remove", w.id, "--delete"], ctx);
      if (await ctx.io.confirm(`Forget ${w.id} and keep its files?`, false)) return runCli(["workspace", "remove", w.id], ctx);
      ctx.io.say("nothing removed");
      return true;
    });
  /** What Enter on a workspace offers: the same actions as the letter keys. */
  const actionsOf = (w: WorkspaceRow): { label: string; run: () => void }[] => [
    ...(w.archived
      ? []
      : [
          { label: `Claude host ${w.hosts?.claude ? "off" : "on"}`, run: () => toggleHost(w, "claude") },
          { label: `Antigravity host ${w.hosts?.agy ? "off" : "on"}`, run: () => toggleHost(w, "agy") },
        ]),
    { label: "Rename", run: () => setMode({ k: "rename", ws: w }) },
    { label: w.archived ? "Restore" : "Archive", run: () => archive(w) },
    { label: "Remove", run: () => remove(w) },
  ];

  // A Choose whose workspace vanished is closed.
  const stale = mode.k === "actions" && !acting;
  useEffect(() => {
    if (stale) list();
  }, [stale]); // eslint-disable-line react-hooks/exhaustive-deps
  useKeys((input, key) => {
    if (mode.k !== "list") return;
    if (input === "n") return setMode({ k: "kind" });
    if (input === "u") return load.reload();
    if (key.return) return ws ? setMode({ k: "actions", ws }) : at === rows.length ? setMode({ k: "kind" }) : load.reload();
    if (!ws) return;
    if ((input === "c" || input === "g") && !ws.archived) return toggleHost(ws, input === "c" ? "claude" : "agy");
    if (input === "e") return setMode({ k: "rename", ws });
    if (input === "a") return archive(ws);
    if (input === "x") return remove(ws);
  });

  const submitSource = (kind: Kind, name: string, value: string) => {
    list();
    const v = value.trim();
    if (kind === "github") {
      const repos = v.split(/[\s,]+/).filter(Boolean);
      return void runCommand(svc, `New workspace ${name}`, ["workspace", "new", name, ...(repos.length > 0 ? ["--repo", ...repos] : [])]);
    }
    if (kind === "create") return void runCommand(svc, `New workspace ${name}`, ["workspace", "new", name, "--create", v]);
    return void runCommand(svc, `Add folder ${v}`, ["workspace", "add", v, ...(name ? ["--name", name] : [])]);
  };

  return (
    <Box flexDirection="column">
      <Title>Workspaces</Title>
      <Dim>{load.data ? (load.data.source === "daemon" ? "From the daemon" : "From the store (daemon stopped)") : "Reading"}</Dim>
      <Text dimColor wrap="truncate">{ws ? `${ws.name}: ${ws.folder}${ws.repos.length > 0 ? `  [${ws.repos.map((r) => r.id).join(", ")}]` : ""}` : " "}</Text>
      <Box flexDirection="column">
        <Text dimColor wrap="truncate">{"  " + "Name".padEnd(NAME) + "Claude".padEnd(COL) + "Antigravity".padEnd(COL) + "Repos"}</Text>
        <Rows
          items={[...rows, "new", "refresh"] as const}
          at={at}
          height={Math.max(2, size.rows - 6 - (mode.k === "list" ? 0 : 6))}
          empty=""
          render={(w, sel) =>
            typeof w === "string" ? (
              <Text bold={sel}>{w === "new" ? "New workspace" : "Refresh"}</Text>
            ) : (
              <Text bold={sel} dimColor={w.archived} wrap="truncate">
                {(w.name + (w.archived ? " (archived)" : "")).padEnd(NAME).slice(0, NAME - 1).padEnd(NAME)}
                <HostCell s={w.host_status?.claude} on={w.hosts?.claude} />
                <HostCell s={w.host_status?.agy} on={w.hosts?.agy} />
                {w.repos.length}
              </Text>
            )
          }
        />
        {load.data && rows.length === 0 ? <Dim>No workspaces. Press n to make one.</Dim> : null}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {mode.k === "actions" && acting ? (
          <Choose
            title={acting.name}
            items={actionsOf(acting)}
            label={(a) => a.label}
            onPick={(a) => {
              list();
              a.run();
            }}
            onCancel={list}
          />
        ) : null}
        {mode.k === "kind" ? <Choose title="New workspace" items={KINDS} label={(k) => k.label} onPick={(k) => setMode({ k: "name", kind: k.kind })} onCancel={list} /> : null}
        {mode.k === "name" ? (
          <TextField
            label={mode.kind === "folder" ? "Name (blank: the folder's name):" : "Name:"}
            onSubmit={(name) => (name.trim() === "" && mode.kind !== "folder" ? list() : setMode({ k: "source", kind: mode.kind, name: name.trim() }))}
            onCancel={list}
          />
        ) : null}
        {mode.k === "source" ? (
          <TextField
            label={mode.kind === "github" ? "Repos (owner/name, space separated):" : mode.kind === "create" ? "New repo (owner/name, private):" : "Folder path:"}
            onSubmit={(v) => submitSource(mode.kind, mode.name, v)}
            onCancel={list}
          />
        ) : null}
        {mode.k === "rename" ? (
          <TextField
            label={`Rename ${mode.ws.name} to:`}
            initial={mode.ws.name}
            onSubmit={(name) => {
              list();
              if (name.trim() === "" || name.trim() === mode.ws.name) return;
              void runJob(svc, `Rename ${mode.ws.name}`, async (ctx) => {
                const r = await workspaceCommand(ctx, "workspace.update", { workspace: mode.ws.id, name: name.trim() });
                ctx.io.say(r.ok ? `${mode.ws.id}: renamed to ${name.trim()}` : (r.error ?? "workspace.update failed"));
                return r.ok;
              });
            }}
            onCancel={list}
          />
        ) : null}
      </Box>
      {mode.k === "list" ? (
        <Legend keys={[["Enter", "actions"], ["n", "new"], ["c", "Claude host"], ["g", "Antigravity host"], ["e", "rename"], ["a", ws?.archived ? "restore" : "archive"], ["x", "remove"], ["u", "refresh"]]} />
      ) : null}
    </Box>
  );
}
