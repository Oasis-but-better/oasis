// Repo git view and branch switcher: shared by the Workspaces detail flow and the Workspace lane's Repos tab.

import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import type { RepoCheckResult } from "../../contract/index.ts";
import type { DaemonClient } from "../client.ts";
import { Hint, Note, Pick, Title } from "../ui.tsx";

export function BranchView({ client, workspaceId, repoId, onDone, onCancel }: {
  client: DaemonClient;
  workspaceId: string;
  repoId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const ov = client.state.repoOverviews[`${workspaceId}|${repoId}`];
  const branches = ov?.branches ?? [];
  return (
    <Box flexDirection="column">
      <Title>Switch branch · {repoId}</Title>
      <Pick
        items={branches}
        match={(b) => b.name}
        render={(b, sel) => (
          <Text bold={sel}>
            {b.current ? "* " : "  "}{b.name} <Text dimColor>{b.ahead || b.behind ? `↑${b.ahead} ↓${b.behind}` : ""}</Text>
          </Text>
        )}
        onSelect={async (b) => {
          const a = await client.command("repo.checkout", { workspace: workspaceId, repo: repoId, branch: b.name });
          if (a.ok) onDone();
          else setMsg({ ok: false, text: a.error ?? "failed" });
        }}
        onCancel={onCancel}
      />
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>→/Enter checkout · / filter · ←/Esc back</Hint>
    </Box>
  );
}

export function RepoDetailView({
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
