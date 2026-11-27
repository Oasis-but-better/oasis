// Workspaces: list (with `/` filter), create (github / new / folder), rename, repo git actions, check run, archive, delete.

import { Box, Text } from "ink";
import { Fragment, useEffect, useState, type ReactElement } from "react";
import type { RepoCheckResult, Workspace, WorkspaceSource } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { Hint, Note, Pick, TextField, Title } from "./ui.tsx";

type Flow =
  | { f: "list" }
  | { f: "new-kind" }
  | { f: "new-value"; kind: WorkspaceSource["kind"] }
  | { f: "new-vis"; repo: string }
  | { f: "new-name"; source: WorkspaceSource }
  | { f: "detail"; id: string }
  | { f: "rename"; id: string }
  | { f: "add-repo"; id: string }
  | { f: "attach-github"; id: string }
  | { f: "attach-vis"; id: string; repo: string }
  | { f: "repo-pick"; id: string }
  | { f: "repo-detail"; id: string; repo: string }
  | { f: "repo-branch"; id: string; repo: string }
  | { f: "remove-repo"; id: string }
  | { f: "check-repo"; id: string }
  | { f: "check-value"; id: string; repo: string }
  | { f: "run-check"; id: string }
  | { f: "confirm-delete"; id: string; force: boolean };

function Gone({ onBack }: { onBack: () => void }) {
  useEffect(onBack, []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

const KINDS = [
  { kind: "github" as const, label: "Clone GitHub repos" },
  { kind: "new" as const, label: "Create a new GitHub repo" },
  { kind: "folder" as const, label: "Use an existing Mac folder" },
];
const PROMPT: Record<WorkspaceSource["kind"], string> = {
  github: "Repos (owner/name, comma separated):",
  new: "New repo (owner/name):",
  folder: "Folder path:",
};

export function Workspaces({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [flow, setFlow] = useState<Flow>({ f: "list" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [checkTail, setCheckTail] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const list = client.state.workspaces;
  const root = client.state.machine?.workspace_root;
  const find = (id: string): Workspace | undefined => list.find((w) => w.id === id);

  const run = async (p: Promise<{ ok: boolean; error?: string; result?: Record<string, unknown> }>, done: string, then?: Flow): Promise<boolean> => {
    setBusy(true);
    setCheckTail(undefined);
    const a = await p;
    setBusy(false);
    setMsg({ ok: a.ok, text: a.ok ? done : a.error ?? "failed" });
    if (a.ok && then) setFlow(then);
    return a.ok;
  };
  const status = (
    <>
      {busy ? <Text dimColor>working…</Text> : null}
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      {checkTail?.map((line, i) => <Text key={i} dimColor>{line}</Text>)}
    </>
  );

  const view = ((): ReactElement | null => {
    switch (flow.f) {
      case "list": {
        const items: (Workspace | "new")[] = ["new", ...list];
        return (
          <Box flexDirection="column">
            <Title>Workspaces {root ? `(${root})` : ""}</Title>
            <Pick
              items={items}
              height={14}
              match={(w) => (w === "new" ? "" : `${w.name} ${w.repos.map((r) => r.id).join(" ")}`)}
              render={(w, sel) => (
                w === "new"
                  ? <Text bold={sel}>+ New workspace</Text>
                  : <Text bold={sel} dimColor={w.archived}>{w.name} <Text dimColor>· {w.repos.length} repo{w.repos.length === 1 ? "" : "s"}{w.archived ? " · archived" : ""}</Text></Text>
              )}
              onSelect={(w) => {
                setMsg(undefined);
                setCheckTail(undefined);
                setFlow(w === "new" ? { f: "new-kind" } : { f: "detail", id: w.id });
              }}
              onCancel={onBack}
            />
            {status}
            <Hint>→/Enter open · / filter · ←/Esc back</Hint>
          </Box>
        );
      }
      case "new-kind":
        return (
          <Box flexDirection="column">
            <Title>New workspace</Title>
            <Pick items={KINDS} render={(k) => <Text>{k.label}</Text>} onSelect={(k) => setFlow({ f: "new-value", kind: k.kind })} onCancel={() => setFlow({ f: "list" })} />
          </Box>
        );
      case "new-value":
        return (
          <Box flexDirection="column">
            <Title>New workspace</Title>
            <TextField
              label={PROMPT[flow.kind]}
              onCancel={() => setFlow({ f: "new-kind" })}
              onSubmit={(v) => {
                const t = v.trim();
                if (t === "") return;
                if (flow.kind === "new") return setFlow({ f: "new-vis", repo: t });
                const source: WorkspaceSource = flow.kind === "github"
                  ? { kind: "github", repos: t.split(",").map((s) => s.trim()).filter(Boolean) }
                  : { kind: "folder", path: t };
                setFlow({ f: "new-name", source });
              }}
            />
          </Box>
        );
      case "new-vis":
        return (
          <Box flexDirection="column">
            <Title>Visibility for {flow.repo}</Title>
            <Pick
              items={["Private repository", "Public repository"]}
              render={(t) => <Text>{t}</Text>}
              onSelect={(t) => setFlow({ f: "new-name", source: { kind: "new", repo: flow.repo, private: t.startsWith("Private") } })}
              onCancel={() => setFlow({ f: "new-value", kind: "new" })}
            />
          </Box>
        );
      case "new-name": {
        const { source } = flow;
        const guess = source.kind === "github" ? source.repos[0]?.split("/").pop() : source.kind === "new" ? source.repo.split("/").pop() : source.path.split("/").pop();
        return (
          <Box flexDirection="column">
            <Title>New workspace</Title>
            <TextField
              label="Name:"
              initial={guess ?? ""}
              onCancel={() => setFlow({ f: "new-kind" })}
              onSubmit={(name) => {
                if (name.trim() === "") return;
                void run(client.command("workspace.create", { name: name.trim(), source }), "workspace created", { f: "list" });
              }}
            />
            {status}
            <Hint>Cloning can take a while.</Hint>
          </Box>
        );
      }
      case "detail": {
        const w = find(flow.id);
        if (!w) return <Gone onBack={() => setFlow({ f: "list" })} />;
        const hasChecks = w.repos.some((r) => Boolean(r.check));
        const actions = [
          ...(w.repos.length > 0 ? ["Repos & git"] : []),
          "Rename workspace",
          "Add a repo",
          "Attach to GitHub repo",
          "Remove a repo",
          "Set a repo's check",
          ...(hasChecks ? ["Run a repo's check"] : []),
          w.archived ? "Restore" : "Archive",
          "Delete",
          "Back",
        ];
        return (
          <Box flexDirection="column">
            <Title>{w.name}{w.archived ? " (archived)" : ""}</Title>
            <Text dimColor>{w.folder} · {w.managed ? "managed by Oasis" : "existing Mac folder"}</Text>
            {w.repos.map((r) => <Text key={r.id}>  {r.id} <Text dimColor>check: {r.check ?? "not set"}</Text></Text>)}
            <Box marginTop={1} flexDirection="column">
              <Pick
                items={actions}
                height={10}
                render={(a) => <Text>{a}</Text>}
                onSelect={(a) => {
                  setMsg(undefined);
                  setCheckTail(undefined);
                  if (a === "Repos & git") {
                    if (w.repos.length === 1 && w.repos[0]) setFlow({ f: "repo-detail", id: w.id, repo: w.repos[0].id });
                    else setFlow({ f: "repo-pick", id: w.id });
                  }
                  else if (a === "Rename workspace") setFlow({ f: "rename", id: w.id });
                  else if (a === "Add a repo") setFlow({ f: "add-repo", id: w.id });
                  else if (a === "Attach to GitHub repo") setFlow({ f: "attach-github", id: w.id });
                  else if (a === "Remove a repo") setFlow({ f: "remove-repo", id: w.id });
                  else if (a === "Set a repo's check") setFlow({ f: "check-repo", id: w.id });
                  else if (a === "Run a repo's check") setFlow({ f: "run-check", id: w.id });
                  else if (a === "Archive") void run(client.command("workspace.archive", { workspace: w.id }), "archived");
                  else if (a === "Restore") void run(client.command("workspace.restore", { workspace: w.id }), "restored");
                  else if (a === "Delete") setFlow({ f: "confirm-delete", id: w.id, force: false });
                  else setFlow({ f: "list" });
                }}
                onCancel={() => setFlow({ f: "list" })}
              />
            </Box>
            {status}
            <Hint>→/Enter open · ←/Esc back</Hint>
          </Box>
        );
      }
      case "repo-pick": {
        const w = find(flow.id);
        return (
          <Box flexDirection="column">
            <Title>Repos in {w?.name ?? flow.id}</Title>
            <Pick
              items={w?.repos ?? []}
              match={(r) => r.id}
              render={(r) => <Text>{r.id} <Text dimColor>{r.check ?? ""}</Text></Text>}
              onSelect={(r) => setFlow({ f: "repo-detail", id: flow.id, repo: r.id })}
              onCancel={() => setFlow({ f: "detail", id: flow.id })}
            />
            <Hint>→/Enter open · / filter · ←/Esc back</Hint>
          </Box>
        );
      }
      case "repo-detail":
        return (
          <RepoDetailView
            client={client}
            workspaceId={flow.id}
            repoId={flow.repo}
            onSwitchBranch={() => setFlow({ f: "repo-branch", id: flow.id, repo: flow.repo })}
            onBack={() => setFlow({ f: "detail", id: flow.id })}
          />
        );
      case "repo-branch": {
        const ov = client.state.repoOverviews[`${flow.id}|${flow.repo}`];
        const branches = ov?.branches ?? [];
        return (
          <Box flexDirection="column">
            <Title>Switch branch · {flow.repo}</Title>
            <Pick
              items={branches}
              match={(b) => b.name}
              render={(b, sel) => (
                <Text bold={sel}>
                  {b.current ? "* " : "  "}{b.name} <Text dimColor>{b.ahead || b.behind ? `↑${b.ahead} ↓${b.behind}` : ""}</Text>
                </Text>
              )}
              onSelect={(b) => void run(client.command("repo.checkout", { workspace: flow.id, repo: flow.repo, branch: b.name }), `checked out ${b.name}`, { f: "repo-detail", id: flow.id, repo: flow.repo })}
              onCancel={() => setFlow({ f: "repo-detail", id: flow.id, repo: flow.repo })}
            />
            {status}
            <Hint>→/Enter checkout · / filter · ←/Esc back</Hint>
          </Box>
        );
      }
      case "rename": {
        const w = find(flow.id);
        return (
          <Box flexDirection="column">
            <Title>Rename {w?.name ?? flow.id}</Title>
            <TextField
              label="New name:"
              initial={w?.name ?? ""}
              onCancel={() => setFlow({ f: "detail", id: flow.id })}
              onSubmit={(v) => v.trim() && void run(client.command("workspace.update", { workspace: flow.id, name: v.trim() }), "renamed", { f: "detail", id: flow.id })}
            />
            {status}
          </Box>
        );
      }
      case "add-repo":
        return (
          <Box flexDirection="column">
            <TextField
              label="Repo to clone (owner/name):"
              onCancel={() => setFlow({ f: "detail", id: flow.id })}
              onSubmit={(v) => v.trim() && void run(client.command("repo.add", { workspace: flow.id, repo: v.trim() }), "repo added", { f: "detail", id: flow.id })}
            />
            {status}
          </Box>
        );
      case "attach-github":
        return (
          <Box flexDirection="column">
            <TextField
              label="Create GitHub repo from folder (owner/name):"
              onCancel={() => setFlow({ f: "detail", id: flow.id })}
              onSubmit={(v) => v.trim() && setFlow({ f: "attach-vis", id: flow.id, repo: v.trim() })}
            />
            {status}
          </Box>
        );
      case "attach-vis":
        return (
          <Box flexDirection="column">
            <Title>Visibility for {flow.repo}</Title>
            <Pick
              items={["Private repository", "Public repository"]}
              render={(t) => <Text>{t}</Text>}
              onSelect={(t) => void run(
                client.command("repo.attach_github", { workspace: flow.id, repo: flow.repo, private: t.startsWith("Private"), create: true }),
                "attached to GitHub",
                { f: "detail", id: flow.id },
              )}
              onCancel={() => setFlow({ f: "attach-github", id: flow.id })}
            />
            {status}
          </Box>
        );
      case "remove-repo":
      case "check-repo":
      case "run-check": {
        const w = find(flow.id);
        const repos = flow.f === "run-check" ? (w?.repos ?? []).filter((r) => Boolean(r.check)) : (w?.repos ?? []);
        const title = flow.f === "remove-repo"
          ? "Remove which repo?"
          : flow.f === "check-repo"
            ? "Set the check of which repo?"
            : "Run check on which repo?";
        return (
          <Box flexDirection="column">
            <Title>{title}</Title>
            <Pick
              items={repos}
              match={(r) => r.id}
              render={(r) => <Text>{r.id} <Text dimColor>{r.check ?? ""}</Text></Text>}
              onSelect={async (r) => {
                if (flow.f === "remove-repo") {
                  void run(client.command("repo.remove", { workspace: flow.id, repo: r.id }), "repo removed", { f: "detail", id: flow.id });
                } else if (flow.f === "check-repo") {
                  setFlow({ f: "check-value", id: flow.id, repo: r.id });
                } else {
                  setBusy(true);
                  const a = await client.command("repo.run_check", { workspace: flow.id, repo: r.id });
                  setBusy(false);
                  const res = a.result as RepoCheckResult | undefined;
                  if (a.ok && res) {
                    setMsg({ ok: res.ok, text: `${r.id}: ${res.ok ? "passed" : `failed (exit ${res.exit_code})`} in ${res.duration_ms}ms` });
                    const lines = res.output.trim().split("\n").slice(-6);
                    setCheckTail(lines.length && lines[0] !== "" ? lines : undefined);
                    setFlow({ f: "detail", id: flow.id });
                  } else {
                    setMsg({ ok: false, text: a.error ?? "check failed" });
                  }
                }
              }}
              onCancel={() => setFlow({ f: "detail", id: flow.id })}
            />
            {status}
            <Hint>→/Enter select · / filter · ←/Esc back</Hint>
          </Box>
        );
      }
      case "check-value":
        return (
          <TextField
            label={`Check command for ${flow.repo} (empty clears):`}
            initial={find(flow.id)?.repos.find((r) => r.id === flow.repo)?.check ?? ""}
            onCancel={() => setFlow({ f: "detail", id: flow.id })}
            onSubmit={(v) => void run(client.command("workspace.update", { workspace: flow.id, checks: { [flow.repo]: v.trim() === "" ? null : v.trim() } }), "check saved", { f: "detail", id: flow.id })}
          />
        );
      case "confirm-delete":
        return (
          <DeleteWorkspaceView
            client={client}
            workspace={find(flow.id)}
            workspaceId={flow.id}
            force={flow.force}
            onDelete={async (force) => {
              const ok = await run(client.command("workspace.delete", { workspace: flow.id, ...(force ? { force: true } : {}) }), "deleted", { f: "list" });
              if (!ok) setFlow({ f: "confirm-delete", id: flow.id, force: true });
            }}
            onCancel={() => setFlow({ f: "detail", id: flow.id })}
            status={status}
          />
        );
    }
  })();
  return <Fragment key={flow.f}>{view}</Fragment>;
}

function DeleteWorkspaceView({
  client, workspace, workspaceId, force, onDelete, onCancel, status,
}: {
  client: DaemonClient;
  workspace: Workspace | undefined;
  workspaceId: string;
  force: boolean;
  onDelete: (force: boolean) => Promise<void>;
  onCancel: () => void;
  status: ReactElement;
}) {
  useEffect(() => {
    void client.command("workspace.inspect", { workspace: workspaceId });
  }, [client, workspaceId]);
  const inspect = client.state.workspaceInspects[workspaceId];
  const unpushed = inspect?.unpushed ?? [];
  return (
    <Box flexDirection="column">
      <Title>Delete {workspace?.name ?? workspaceId}?</Title>
      <Text>{force ? "Unpushed work will be lost." : "Oasis checks for unpushed work first. A folder Oasis made is removed."}</Text>
      {unpushed.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          {unpushed.map((u) => {
            const parts = [
              u.uncommitted_changes ? "uncommitted changes" : "",
              u.unpushed_commits ? `${u.unpushed_commits} unpushed commits` : "",
              u.stashes ? `${u.stashes} stashes` : "",
              u.detached_commits ? `${u.detached_commits} detached commits` : "",
            ].filter(Boolean);
            return <Text key={u.repo} color="yellow">{u.repo}: {parts.join(", ")}</Text>;
          })}
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Pick
          items={["Delete", "Cancel"]}
          render={(t) => <Text color={t === "Delete" ? "red" : undefined}>{t}</Text>}
          onSelect={(t) => (t === "Cancel" ? onCancel() : void onDelete(force))}
          onCancel={onCancel}
        />
      </Box>
      {status}
    </Box>
  );
}

function RepoDetailView({
  client, workspaceId, repoId, onSwitchBranch, onBack,
}: {
  client: DaemonClient;
  workspaceId: string;
  repoId: string;
  onSwitchBranch: () => void;
  onBack: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [tail, setTail] = useState<string[]>();
  const ov = client.state.repoOverviews[`${workspaceId}|${repoId}`];

  useEffect(() => {
    void client.command("repo.overview", { workspace: workspaceId, repo: repoId });
  }, [client, workspaceId, repoId]);

  const dirty = ov ? ov.status.staged + ov.status.unstaged + ov.status.untracked + ov.status.conflicted : 0;
  const actions = ["Fetch", "Pull", ...(ov?.branches.length ? ["Switch branch"] : []), "Run check", "Refresh", "Back"];

  return (
    <Box flexDirection="column">
      <Title>{repoId}</Title>
      {ov ? (
        <Box flexDirection="column">
          <Text>
            Branch: <Text bold>{ov.status.branch}</Text>
            <Text dimColor>
              {ov.status.ahead || ov.status.behind ? ` · ↑${ov.status.ahead} ↓${ov.status.behind}` : ""}
              {dirty > 0 ? ` · ${dirty} uncommitted` : " · clean"}
              {ov.counts ? ` · ${ov.counts.open} open PRs` : ""}
            </Text>
          </Text>
        </Box>
      ) : (
        <Text dimColor>reading git status…</Text>
      )}
      <Box marginTop={1}>
        <Pick
          items={actions}
          height={7}
          render={(a) => <Text>{a}</Text>}
          onSelect={async (a) => {
            if (a === "Back") return onBack();
            if (a === "Switch branch") return onSwitchBranch();
            setMsg(undefined);
            setTail(undefined);
            setBusy(true);
            if (a === "Refresh") {
              const r = await client.command("repo.overview", { workspace: workspaceId, repo: repoId, fresh: true });
              setBusy(false);
              setMsg({ ok: r.ok, text: r.ok ? "refreshed" : r.error ?? "failed" });
            } else if (a === "Fetch") {
              const r = await client.command("repo.fetch", { workspace: workspaceId, repo: repoId });
              setBusy(false);
              setMsg({ ok: r.ok, text: r.ok ? "fetched" : r.error ?? "fetch failed" });
            } else if (a === "Pull") {
              const r = await client.command("repo.pull", { workspace: workspaceId, repo: repoId });
              setBusy(false);
              setMsg({ ok: r.ok, text: r.ok ? "pulled" : r.error ?? "pull failed" });
            } else if (a === "Run check") {
              const r = await client.command("repo.run_check", { workspace: workspaceId, repo: repoId });
              setBusy(false);
              const res = r.result as RepoCheckResult | undefined;
              if (r.ok && res) {
                setMsg({ ok: res.ok, text: `${res.ok ? "passed" : `failed (exit ${res.exit_code})`} in ${res.duration_ms}ms` });
                const lines = res.output.trim().split("\n").slice(-5);
                if (lines.length && lines[0] !== "") setTail(lines);
              } else {
                setMsg({ ok: false, text: r.error ?? "check failed" });
              }
            }
          }}
          onCancel={onBack}
        />
      </Box>
      {busy ? <Text dimColor>working…</Text> : null}
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      {tail?.map((l, i) => <Text key={i} dimColor>{l}</Text>)}
      <Hint>→/Enter run · ←/Esc back</Hint>
    </Box>
  );
}
