// Environment of a workspace's repo: the .env files with each key set or missing, and a masked field to change one.
// A value is typed here, written by `setEnv`, and never shown, logged or kept: the job output names the key and the file only.

import { Box, Text, useInput } from "ink";
import { useState } from "react";
import type { EnvFile, EnvKey, Repo } from "../../contract/index.ts";
import { envFiles, setEnv } from "../../workspace/env.ts";
import { useLoad, type WorkspaceRow } from "../data.ts";
import { runJob, useServices } from "../services.ts";
import { Choose, Dim, Rows, TextField, useModal } from "../ui.tsx";

interface Item {
  file: EnvFile;
  key: EnvKey;
}

const word = (k: EnvKey): { text: string; color?: string } =>
  k.set ? { text: "set", color: "green" } : k.in_env ? { text: "missing", color: "yellow" } : { text: "template only", color: "yellow" };

function Keys({ repo, onClose }: { repo: Repo; onClose: () => void }) {
  const svc = useServices();
  const load = useLoad(() => envFiles(repo.path));
  const items: Item[] = (load.data ?? []).flatMap((file) => file.keys.map((key) => ({ file, key })));
  const [at, setAt] = useState(0);
  const [editing, setEditing] = useState<Item | undefined>();
  const cur = Math.min(at, Math.max(0, items.length - 1));
  useModal();
  useInput(
    (_input, key) => {
      if (key.escape) return onClose();
      if (key.upArrow) return setAt(Math.max(0, cur - 1));
      if (key.downArrow) return setAt(Math.min(items.length - 1, cur + 1));
      if (key.return && items[cur]) setEditing(items[cur]);
    },
    { isActive: editing === undefined },
  );

  const save = (it: Item, value: string) =>
    void runJob(svc, `Set ${it.key.key}`, async (ctx) => {
      const where = `${it.key.key} in ${repo.id} ${it.file.path}`;
      try {
        await setEnv(repo.path, { path: it.file.path, values: { [it.key.key]: value } });
      } catch (e) {
        const m = (e as Error).message;
        if (!m.startsWith("env_not_ignored")) return (ctx.io.say(m), false);
        if (!(await ctx.io.confirm("Add to this Mac's git exclude and save?"))) return (ctx.io.say(`${it.key.key} not saved`), false);
        try {
          await setEnv(repo.path, { path: it.file.path, values: { [it.key.key]: value }, exclude: true });
        } catch (e2) {
          return (ctx.io.say((e2 as Error).message), false);
        }
      }
      ctx.io.say(`set ${where}`);
      return true;
    });

  return (
    <Box flexDirection="column">
      <Text bold>Environment: {repo.id}</Text>
      {load.error ? <Text color="red">{load.error}</Text> : null}
      <Rows
        items={items}
        at={cur}
        height={8}
        empty={load.data ? "No env files. Add a .env.example to the repo." : "Reading"}
        render={({ file, key }, sel) => {
          const w = word(key);
          return (
            <Text bold={sel} wrap="truncate">
              {file.path.padEnd(14)}{key.key.padEnd(28)}
              <Text {...(w.color ? { color: w.color } : {})}>{w.text}</Text>
            </Text>
          );
        }}
      />
      {editing ? (
        <TextField
          label={`${editing.key.key} in ${editing.file.path}:`}
          mask
          onSubmit={(v) => {
            const it = editing;
            setEditing(undefined);
            if (v !== "") save(it, v);
          }}
          onCancel={() => setEditing(undefined)}
        />
      ) : (
        <Dim>Up/Down choose   Enter change a value   Esc close</Dim>
      )}
    </Box>
  );
}

export function EnvView({ ws, onClose }: { ws: WorkspaceRow; onClose: () => void }) {
  const [repo, setRepo] = useState<Repo | undefined>(ws.repos.length === 1 ? ws.repos[0] : undefined);
  if (ws.repos.length === 0) return <NoRepos onClose={onClose} />;
  if (!repo) return <Choose title={`Environment: which repo of ${ws.name}?`} items={ws.repos} label={(r) => r.id} onPick={setRepo} onCancel={onClose} />;
  return <Keys repo={repo} onClose={onClose} />;
}

function NoRepos({ onClose }: { onClose: () => void }) {
  useModal();
  useInput((_i, key) => {
    if (key.escape || key.return) onClose();
  });
  return <Dim>This workspace has no repos. Esc closes.</Dim>;
}
