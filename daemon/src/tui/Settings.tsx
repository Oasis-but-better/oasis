// Settings: lead, keys and sign-ins (status only), worker CLI, max workers, pushback, auto-rebase, devices, autostart, update.

import { Box, Text } from "ink";
import { Fragment, useEffect, useState, type ReactElement } from "react";
import { restartDaemon, daemonRunning } from "../cli/daemonctl.ts";
import { autostartEnabled, autostartOff, autostartOn } from "../cli/launchd.ts";
import { pairRevoke } from "../cli/pair.ts";
import { stopDaemon } from "../cli/daemonctl.ts";
import { updateDaemon } from "../cli/update.ts";
import type { CommandArgs, Pushback, WorkerProvider } from "../contract/index.ts";
import type { TokenRow } from "../store/index.ts";
import { listDeviceRows } from "./admin.ts";
import type { DaemonClient } from "./client.ts";
import { LeadSetup, OAuthStep } from "./LeadSetup.tsx";
import { saveKey } from "./leadChoice.ts";
import { mintCode } from "./localPair.ts";
import { buildProviderRows, formatTokens, type ProviderRow } from "./registry.ts";
import { useServices } from "./services.ts";
import { Hint, Note, Pick, TextField, Title } from "./ui.tsx";

const WORKERS: { id: WorkerProvider; label: string }[] = [
  { id: "antigravity", label: "Antigravity" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
];
const PUSHBACK: Pushback[] = ["gentle", "balanced", "firm"];

type Page = "menu" | "lead" | "keys" | "worker" | "max" | "pushback" | "devices" | "autostart" | "update";

export function Settings({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const svc = useServices();
  const [page, setPage] = useState<Page>("menu");
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const s = client.state.settings;
  const back = () => setPage("menu");
  const set = async (args: CommandArgs<"settings.update">, done: string) => {
    const a = await client.command("settings.update", args);
    setMsg({ ok: a.ok, text: a.ok ? done : a.error ?? "failed" });
    if (a.ok) back();
  };

  const view = ((): ReactElement => {
  switch (page) {
    case "menu": {
      const items = [
        { id: "lead" as const, label: "Lead agent", value: `${s.agent_provider ?? "-"}/${s.agent_model ?? "default"} · compact at ${s.context_limit ? formatTokens(s.context_limit) : "model window"}` },
        { id: "keys" as const, label: "Keys and sign-ins", value: "" },
        { id: "worker" as const, label: "Default worker CLI", value: s.worker_provider ?? "antigravity" },
        { id: "max" as const, label: "Max workers", value: String(s.max_workers ?? 3) },
        { id: "pushback" as const, label: "Pushback", value: s.pushback ?? "balanced" },
        { id: "rebase" as const, label: "Auto-rebase", value: s.auto_rebase === false ? "off" : "on" },
        { id: "devices" as const, label: "Devices", value: "" },
        { id: "autostart" as const, label: "Autostart", value: autostartEnabled(svc.ctx) ? "on" : "off" },
        { id: "update" as const, label: "Update Oasis", value: "" },
        { id: "back" as const, label: "Back", value: "" },
      ];
      return (
        <Box flexDirection="column">
          <Title>Settings</Title>
          <Pick
            items={items}
            height={10}
            render={(i, sel) => <Text bold={sel}>{i.label.padEnd(20)}<Text dimColor>{i.value}</Text></Text>}
            onSelect={(i) => {
              setMsg(undefined);
              if (i.id === "back") return onBack();
              if (i.id === "rebase") return void set({ auto_rebase: s.auto_rebase === false }, "auto-rebase changed");
              setPage(i.id);
            }}
            onCancel={onBack}
          />
          {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
        </Box>
      );
    }
    case "lead":
      return <LeadSetup client={client} onCancel={back} onDone={(c) => (setMsg({ ok: true, text: `lead is now ${c.provider}/${c.model}` }), back())} />;
    case "keys":
      return <Keys client={client} onBack={back} />;
    case "worker":
      return (
        <Box flexDirection="column">
          <Title>Default worker CLI</Title>
          <Pick items={WORKERS} render={(w) => <Text>{w.label}{w.id === s.worker_provider ? " (current)" : ""}</Text>} onSelect={(w) => void set({ worker_provider: w.id }, `workers: ${w.label}`)} onCancel={back} />
        </Box>
      );
    case "max":
      return (
        <TextField
          label="Max workers per Mac:"
          initial={String(s.max_workers ?? 3)}
          onCancel={back}
          onSubmit={(v) => (/^\d+$/.test(v.trim()) && Number(v) >= 1 ? void set({ max_workers: Number(v) }, "max workers saved") : setMsg({ ok: false, text: "Type a whole number, 1 or more." }))}
        />
      );
    case "pushback":
      return (
        <Box flexDirection="column">
          <Title>Pushback</Title>
          <Pick items={PUSHBACK} render={(p) => <Text>{p}{p === s.pushback ? " (current)" : ""}</Text>} onSelect={(p) => void set({ pushback: p }, `pushback: ${p}`)} onCancel={back} />
        </Box>
      );
    case "devices":
      return <Devices onBack={back} />;
    case "autostart":
      return <Autostart onBack={back} />;
    case "update":
      return <Update onBack={back} />;
  }
  })();
  return <Fragment key={page}>{view}</Fragment>;
}

interface CredRow { id: string; kind: "key" | "sign-in" }

function Keys({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const svc = useServices();
  const [rows, setRows] = useState<CredRow[]>();
  const [mode, setMode] = useState<{ m: "list" } | { m: "act"; row: CredRow } | { m: "key"; id: string } | { m: "add" } | { m: "oauth"; p: ProviderRow }>({ m: "list" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const [tick, setTick] = useState(0);
  const providers = buildProviderRows(svc.models);
  const keyed = Object.entries(client.state.settings.api_keys ?? {}).filter(([, v]) => v.set).map(([id]) => id);

  useEffect(() => {
    let live = true;
    (async () => {
      const out: CredRow[] = keyed.map((id) => ({ id, kind: "key" }));
      for (const p of providers) if (p.oauth && !keyed.includes(p.id) && (await svc.keys.has(p.id))) out.push({ id: p.id, kind: "sign-in" });
      if (live) setRows(out.sort((a, b) => a.id.localeCompare(b.id)));
    })();
    return () => void (live = false);
  }, [tick, keyed.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const done = (ok: boolean, text: string) => (setMsg({ ok, text }), setMode({ m: "list" }), setTick((t) => t + 1));

  if (mode.m === "key") {
    const id = mode.id;
    return (
      <Box key="key" flexDirection="column">
        <TextField
          label={`${id} API key:`}
          hidden
          onCancel={() => setMode({ m: "list" })}
          onSubmit={(k) =>
            k.trim() === "" ? setMode({ m: "list" }) : saveKey(client, id, k.trim()).then(() => done(true, `${id} key stored`), (e: Error) => done(false, e.message))
          }
        />
        <Hint>Stored in the Keychain. Input is hidden.</Hint>
      </Box>
    );
  }
  if (mode.m === "oauth") return <OAuthStep provider={mode.p} onBack={() => setMode({ m: "list" })} onDone={() => done(true, `signed in to ${mode.p.name}`)} />;
  if (mode.m === "add") {
    return (
      <Box key="add" flexDirection="column">
        <Title>Add a key or sign-in</Title>
        <Pick
          items={providers.filter((p) => p.key || p.oauth)}
          match={(p) => `${p.name} ${p.id}`}
          height={14}
          render={(p) => <Text>{p.name.padEnd(28)}<Text dimColor>{p.auth}</Text></Text>}
          onSelect={(p) => setMode(p.key ? { m: "key", id: p.id } : { m: "oauth", p })}
          onCancel={() => setMode({ m: "list" })}
        />
      </Box>
    );
  }
  if (mode.m === "act") {
    const row = mode.row;
    const items = row.kind === "key" ? ["Replace the key", "Remove", "Back"] : ["Remove the sign-in", "Back"];
    return (
      <Box key="act" flexDirection="column">
        <Title>{row.id} ({row.kind})</Title>
        <Pick
          items={items}
          render={(t) => <Text>{t}</Text>}
          onSelect={async (t) => {
            if (t === "Replace the key") return setMode({ m: "key", id: row.id });
            if (t === "Back") return setMode({ m: "list" });
            if (row.kind === "key") {
              const a = await client.command("apikey.remove", { provider: row.id });
              return done(a.ok, a.ok ? `${row.id} key removed` : a.error ?? "failed");
            }
            try {
              await svc.models.logout(row.id);
              done(true, `${row.id} signed out`);
            } catch (e) {
              done(false, (e as Error).message);
            }
          }}
          onCancel={() => setMode({ m: "list" })}
        />
      </Box>
    );
  }
  const items: (CredRow | "add")[] = [...(rows ?? []), "add"];
  return (
    <Box key="list" flexDirection="column">
      <Title>Keys and sign-ins</Title>
      <Text dimColor>Status only. A value is never shown.</Text>
      {rows === undefined ? <Text dimColor>checking the Keychain…</Text> : null}
      <Pick
        items={items}
        render={(r, sel) => (r === "add" ? <Text bold={sel}>+ Add a key or sign-in</Text> : <Text bold={sel}>{r.id.padEnd(28)}<Text color="green">{r.kind === "key" ? "key set" : "signed in"}</Text></Text>)}
        onSelect={(r) => (r === "add" ? setMode({ m: "add" }) : setMode({ m: "act", row: r }))}
        onCancel={onBack}
      />
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
    </Box>
  );
}

function Devices({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const [rows, setRows] = useState<TokenRow[]>(() => listDeviceRows(ctx));
  const [code, setCode] = useState<string>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const items: (TokenRow | "pair")[] = ["pair", ...rows];
  return (
    <Box flexDirection="column">
      <Title>Devices</Title>
      <Pick
        items={items}
        render={(r, sel) =>
          r === "pair" ? <Text bold={sel}>+ Pair a device (show a code)</Text> : <Text bold={sel} dimColor={r.revoked_at !== null}>{r.device.padEnd(14)}{r.hash.slice(0, 12)}  {r.created_at.slice(0, 10)}{r.revoked_at ? "  revoked" : ""}</Text>
        }
        onSelect={(r) => {
          if (r === "pair") return setCode(mintCode(ctx));
          if (r.revoked_at) return;
          const out = pairRevoke(ctx, r.hash);
          setMsg({ ok: out.ok, text: out.message });
          setRows(listDeviceRows(ctx));
        }}
        onCancel={onBack}
      />
      {code ? <Text>Pairing code: <Text bold color="cyan">{code}</Text> <Text dimColor>(5 minutes, one use). Type it in the Oasis app.</Text></Text> : null}
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>Enter on a device revokes it.</Hint>
    </Box>
  );
}

function Autostart({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const [msg, setMsg] = useState<string>();
  const on = autostartEnabled(ctx);
  return (
    <Box flexDirection="column">
      <Title>Autostart: {on ? "on" : "off"}</Title>
      <Pick
        items={[on ? "Turn off" : "Turn on", "Back"]}
        render={(t) => <Text>{t}</Text>}
        onSelect={async (t) => {
          if (t === "Back") return onBack();
          if (!on && daemonRunning(ctx)) await stopDaemon(ctx);
          const r = on ? await autostartOff(ctx) : await autostartOn(ctx);
          setMsg(r.message);
        }}
        onCancel={onBack}
      />
      {msg ? <Text>{msg}</Text> : null}
    </Box>
  );
}

function Update({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const [state, setState] = useState<{ working: boolean; text?: string; ok?: boolean }>({ working: false });
  return (
    <Box flexDirection="column">
      <Title>Update Oasis</Title>
      <Text dimColor>Builds the newest commit into the idle slot, swaps it in and restarts the daemon.</Text>
      {state.working ? <Text dimColor>working…</Text> : (
        <Pick
          items={["Update now", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={async (t) => {
            if (t === "Back") return onBack();
            setState({ working: true });
            const r = await updateDaemon(ctx, { restart: () => restartDaemon(ctx), isRunning: () => daemonRunning(ctx) });
            setState({ working: false, ok: r.ok, text: r.message });
          }}
          onCancel={onBack}
        />
      )}
      {state.text ? <Note ok={state.ok}>{state.text}</Note> : null}
    </Box>
  );
}
