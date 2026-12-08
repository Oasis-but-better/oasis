// Environment of a workspace's repo: the .env files with each key set or missing, and a masked field to change one.
// A value is typed here, written by `setEnv`, and never shown, logged or kept: the job output names the key and the file only.

import { Box, Text, useInput } from "ink";
import { useState } from "react";
import type { EnvFile, EnvKey, Repo } from "../../contract/index.ts";
import { ENV_KEY_RE } from "../../contract/guards.ts";
import { envFiles, setEnv, templateEnv } from "../../workspace/env.ts";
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
  /** Adding a key: first its name, then its masked value. */
  const [adding, setAdding] = useState<{ name?: string } | undefined>();
  const cur = Math.min(at, Math.max(0, items.length - 1));
  useModal();
  useInput(
    (input, key) => {
      if (key.escape) return onClose();
      if (key.upArrow) return setAt(Math.max(0, cur - 1));
      if (key.downArrow) return setAt(Math.min(items.length - 1, cur + 1));
      if (key.return && items[cur]) setEditing(items[cur]);
      if (input === "a") setAdding({});
      if (input === "d" && items[cur]) remove(items[cur]);
      if (input === "t") syncAll();
    },
    { isActive: editing === undefined && adding === undefined },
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

  /** Write a key, asking to add the exclude when git does not ignore the file. */
  const write = async (ctx: { io: { confirm(q: string, d?: boolean): Promise<boolean>; say(t: string): void } }, path: string, values: Record<string, string | null>, label: string): Promise<boolean> => {
    try {
      await setEnv(repo.path, { path, values });
      return true;
    } catch (e) {
      const m = (e as Error).message;
      if (!m.startsWith("env_not_ignored")) return (ctx.io.say(m), false);
      if (!(await ctx.io.confirm("Add to this Mac's git exclude and save?"))) return (ctx.io.say(`${label} not saved`), false);
      try {
        await setEnv(repo.path, { path, values, exclude: true });
        return true;
      } catch (e2) {
        return (ctx.io.say((e2 as Error).message), false);
      }
    }
  };

  /** The template question after an add or a delete. Names the keys and the file only. */
  const toTemplate = async (ctx: { io: { confirm(q: string, d?: boolean): Promise<boolean>; say(t: string): void } }, file: EnvFile, change: { add?: string[]; remove?: string[] }): Promise<boolean> => {
    const name = file.template ?? ".env.example";
    const verb = change.add ? `Add ${change.add.join(", ")} to` : `Remove ${(change.remove ?? []).join(", ")} from`;
    if (!(await ctx.io.confirm(`${verb} ${name}?`, true))) return true;
    try {
      const f = await templateEnv(repo.path, { path: file.path, ...change });
      ctx.io.say(`${change.add ? "added" : "removed"} ${(change.add ?? change.remove ?? []).join(", ")} ${change.add ? "to" : "from"} ${f.template ?? name}`);
      return true;
    } catch (e) {
      return (ctx.io.say((e as Error).message), false);
    }
  };

  const target = (): EnvFile => items[cur]?.file ?? load.data?.[0] ?? { path: ".env", exists: false, ignored: false, tracked: false, keys: [] };

  const add = (file: EnvFile, name: string, value: string) =>
    void runJob(svc, `Add ${name}`, async (ctx) => {
      if (!(await write(ctx, file.path, { [name]: value }, name))) return false;
      ctx.io.say(`added ${name} in ${repo.id} ${file.path}`);
      return file.keys.some((k) => k.key === name && k.in_template) || (await toTemplate(ctx, file, { add: [name] }));
    });

  const remove = (it: Item) =>
    void runJob(svc, `Delete ${it.key.key}`, async (ctx) => {
      if (!(await ctx.io.confirm(`Delete ${it.key.key} from ${it.file.path}?`, false))) return (ctx.io.say(`${it.key.key} kept`), true);
      if (it.key.in_env && !(await write(ctx, it.file.path, { [it.key.key]: null }, it.key.key))) return false;
      ctx.io.say(`deleted ${it.key.key} from ${repo.id} ${it.file.path}`);
      return it.key.in_template ? toTemplate(ctx, it.file, { remove: [it.key.key] }) : true;
    });

  /** `t`: every key that is only in a `.env` goes into its template as `KEY=`. */
  const syncAll = () =>
    void runJob(svc, "Update template", async (ctx) => {
      let any = false;
      for (const file of load.data ?? []) {
        const names = file.keys.filter((k) => k.in_env && !k.in_template).map((k) => k.key);
        if (names.length === 0) continue;
        any = true;
        if (!(await toTemplate(ctx, file, { add: names }))) return false;
      }
      if (!any) ctx.io.say("every key in .env is in the template");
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
      {adding ? (
        adding.name === undefined ? (
          <TextField
            key="name"
            label={`New key in ${target().path}:`}
            onSubmit={(v) => {
              if (ENV_KEY_RE.test(v)) return setAdding({ name: v });
              setAdding(undefined);
              void runJob(svc, "Add key", async (ctx) => (ctx.io.say("A key name starts with a letter or _ and has letters, digits, _ or . only"), false));
            }}
            onCancel={() => setAdding(undefined)}
          />
        ) : (
          <TextField
            key="value"
            label={`${adding.name} in ${target().path}:`}
            mask
            onSubmit={(v) => {
              const name = adding.name!;
              setAdding(undefined);
              if (v !== "") add(target(), name, v);
              else void runJob(svc, `Add ${name}`, async (ctx) => (ctx.io.say(`${name} needs a value`), false));
            }}
            onCancel={() => setAdding(undefined)}
          />
        )
      ) : editing ? (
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
        <Dim>Up/Down choose   Enter change   a add   d delete   t template   Esc close</Dim>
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
