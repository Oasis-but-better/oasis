// Workspaces: the list with each one's Claude and Antigravity hosts; new, rename, archive, remove.
// Every write is the CLI's own: `oasis workspace|hosts`, or `workspace.update|archive|restore` through the daemon when it runs.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { runCli } from "../../cli/main.ts";
import { listGithubRepos, workspaceCommand } from "../../cli/wsStore.ts";
import type { GithubRepo, PostMergeReport, PrReviewSignal, WorkspaceHostStatus } from "../../contract/index.ts";
import { EnvView } from "./WorkspaceEnv.tsx";
import { dismissReviewSignal, useLoad, workspaceRows, type WorkspaceRow } from "../data.ts";
import { runCommand, runJob, useServices } from "../services.ts";
import { Choose, Dim, FilterList, Legend, Rows, TextField, Title, useKeys, useScreenSize, useSelection } from "../ui.tsx";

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
  | { k: "pick" }
  | { k: "name"; kind: Kind; repos?: string[] }
  | { k: "source"; kind: Kind; name: string }
  | { k: "env"; ws: WorkspaceRow }
  | { k: "rename"; ws: WorkspaceRow }
  | { k: "actions"; ws: WorkspaceRow };

/** The GitHub repo picker: loads the owner's repos, newest first, and filters as they type. */
function RepoPick({ onPick, onType, onCancel }: { onPick: (repos: string[]) => void; onType: () => void; onCancel: () => void }) {
  const svc = useServices();
  const [state, setState] = useState<{ repos: GithubRepo[]; error?: string } | undefined>();
  useEffect(() => {
    let dead = false;
    void listGithubRepos(svc.ctx).then((r) => !dead && setState(r));
    return () => void (dead = true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <FilterList
      title="Clone which repos?"
      items={state?.repos ?? []}
      label={(r) => `${r.id}${r.private ? "  private" : ""}`}
      keyOf={(r) => r.id}
      multi
      height={7}
      note={state === undefined ? "Loading repos…" : (state.error ?? (state.repos.length === 0 ? "No repos found" : undefined))}
      extra={[{ label: "Type owner/name…", run: onType }]}
      onPick={(rs) => onPick(rs.map((r) => r.id))}
      onCancel={onCancel}
    />
  );
}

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
  const reviews = load.data?.reviews ?? [];
  const postMerges = load.data?.postMerges ?? [];
  const reviewsFor = (w: WorkspaceRow): PrReviewSignal[] => reviews.filter((r) => r.workspace === w.id);
  const lastMergeFor = (w: WorkspaceRow): PostMergeReport | undefined => postMerges.find((m) => m.workspace === w.id);
  // One row per workspace, then "New workspace" and "Refresh".
  const [at] = useSelection(rows.length + 2);
  const [mode, setMode] = useState<Mode>({ k: "list" });
  const ws = rows[at];
  const wsReviews = ws ? reviewsFor(ws) : [];
  const wsMerge = ws ? lastMergeFor(ws) : undefined;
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
  const dismissReview = (r: PrReviewSignal) =>
    void runJob(svc, `Dismiss review #${r.pr_number}`, async (ctx) => {
      const res = await dismissReviewSignal(ctx, r.id);
      ctx.io.say(res.ok ? `dismissed review on #${r.pr_number} (@${r.author})` : (res.error ?? "dismiss failed"));
      return res.ok;
    });
  /** What Enter on a workspace offers: the same actions as the letter keys. */
  const actionsOf = (w: WorkspaceRow): { label: string; run: () => void }[] => {
    const rev = reviewsFor(w)[0];
    return [
      ...(rev ? [{ label: `Dismiss review #${rev.pr_number} (@${rev.author})`, run: () => dismissReview(rev) }] : []),
      ...(w.archived
        ? []
        : [
            { label: `Claude host ${w.hosts?.claude ? "off" : "on"}`, run: () => toggleHost(w, "claude") },
            { label: `Antigravity host ${w.hosts?.agy ? "off" : "on"}`, run: () => toggleHost(w, "agy") },
          ]),
      { label: "Environment", run: () => setMode({ k: "env", ws: w }) },
      { label: "Rename", run: () => setMode({ k: "rename", ws: w }) },
      { label: w.archived ? "Restore" : "Archive", run: () => archive(w) },
      { label: "Remove", run: () => remove(w) },
    ];
  };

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
    if (input === "v") return setMode({ k: "env", ws });
    if (input === "e") return setMode({ k: "rename", ws });
    if (input === "a") return archive(ws);
    if (input === "x") return remove(ws);
    if (input === "d" && wsReviews[0]) return dismissReview(wsReviews[0]);
  });

  const submitSource = (kind: Kind, name: string, value: string) => {
    list();
    const v = value.trim();
    if (kind === "create") return void runCommand(svc, `New workspace ${name}`, ["workspace", "new", name, "--create", v]);
    return void runCommand(svc, `Add folder ${v}`, ["workspace", "add", v, ...(name ? ["--name", name] : [])]);
  };
  const submitRepos = (name: string, repos: string[]) => {
    list();
    void runCommand(svc, `New workspace ${name}`, ["workspace", "new", name, ...(repos.length > 0 ? ["--repo", ...repos] : [])]);
  };

  return (
    <Box flexDirection="column">
      <Title>Workspaces</Title>
      <Dim>{load.data ? (load.data.source === "daemon" ? "From the daemon" : "From the store (daemon stopped)") : "Reading"}</Dim>
      <Text dimColor wrap="truncate">{ws ? `${ws.name}: ${ws.folder}${ws.repos.length > 0 ? `  [${ws.repos.map((r) => r.id).join(", ")}]` : ""}` : " "}</Text>
      {wsReviews[0] ? (
        <Text color="yellow" wrap="truncate">
          {`Review #${wsReviews[0].pr_number} @${wsReviews[0].author}: ${wsReviews[0].excerpt} (d dismiss)`}
        </Text>
      ) : wsMerge ? (
        <Text dimColor wrap="truncate">
          {`Merged #${wsMerge.pr_number} (${wsMerge.branch}): removed ${wsMerge.removed.length}, kept ${wsMerge.kept.length}${wsMerge.default_updated ? ", default ff" : ""}`}
        </Text>
      ) : null}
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
                {reviewsFor(w).length > 0 ? <Text color="yellow">{`  [${reviewsFor(w).length} rev]`}</Text> : null}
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
        {mode.k === "kind" ? <Choose title="New workspace" items={KINDS} label={(k) => k.label} onPick={(k) => setMode(k.kind === "github" ? { k: "pick" } : { k: "name", kind: k.kind })} onCancel={list} /> : null}
        {mode.k === "pick" ? (
          <RepoPick
            onPick={(repos) => setMode({ k: "name", kind: "github", repos })}
            onType={() => setMode({ k: "source", kind: "github", name: "" })}
            onCancel={list}
          />
        ) : null}
        {mode.k === "name" ? (
          <TextField
            label={mode.kind === "folder" ? "Name (blank: the folder's name):" : "Name:"}
            {...(mode.repos?.[0] ? { initial: mode.repos[0].split("/")[1] ?? "" } : {})}
            onSubmit={(name) => {
              const n = name.trim();
              if (mode.repos) return n === "" ? list() : submitRepos(n, mode.repos);
              return n === "" && mode.kind !== "folder" ? list() : setMode({ k: "source", kind: mode.kind, name: n });
            }}
            onCancel={list}
          />
        ) : null}
        {mode.k === "source" ? (
          <TextField
            label={mode.kind === "github" ? "Repos (owner/name, space separated):" : mode.kind === "create" ? "New repo (owner/name, private):" : "Folder path:"}
            onSubmit={(v) => {
              if (mode.kind !== "github") return submitSource(mode.kind, mode.name, v);
              const repos = v.split(/[\s,]+/).filter(Boolean);
              return repos.length === 0 ? list() : setMode({ k: "name", kind: "github", repos });
            }}
            onCancel={list}
          />
        ) : null}
        {mode.k === "env" ? <EnvView ws={mode.ws} onClose={list} /> : null}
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
        <Legend keys={[["Enter", "actions"], ["n", "new"], ...(wsReviews[0] ? [["d", "dismiss review"] as [string, string]] : []), ["c", "Claude host"], ["g", "Antigravity host"], ["v", "env"], ["e", "rename"], ["a", ws?.archived ? "restore" : "archive"], ["x", "remove"], ["u", "refresh"]]} />
      ) : null}
    </Box>
  );
}
