// Machine & CLI setup screen in TUI: readiness, CLIs & tools, keep awake, devices, autostart, update.

import { Box, Text } from "ink";
import { Fragment, useEffect, useState, type ReactElement } from "react";
import { restartDaemon, daemonRunning, stopDaemon } from "../cli/daemonctl.ts";
import { autostartEnabled, autostartOff, autostartOn } from "../cli/launchd.ts";
import { pairRevoke } from "../cli/pair.ts";
import { tailnetStep } from "../cli/tailnetStep.ts";
import { updateDaemon } from "../cli/update.ts";
import type { CommandArgs, KeepAwakeMode, ReadinessCheck } from "../contract/index.ts";
import type { TokenRow } from "../store/index.ts";
import { listDeviceRows } from "./admin.ts";
import type { DaemonClient } from "./client.ts";
import { mintCode } from "./localPair.ts";
import { useServices } from "./services.ts";
import { Hint, Note, Pick, Title } from "./ui.tsx";

type Page = "menu" | "readiness" | "clis" | "awake" | "devices" | "autostart" | "update";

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
          { id: "readiness" as const, label: "Readiness", value: readinessSummary(client.state.readiness) },
          { id: "clis" as const, label: "Agent CLIs & tools", value: `${client.state.workerClis.filter((c) => c.signed_in).length} signed in` },
          { id: "awake" as const, label: "Keep awake", value: awakeLabel(s.keep_awake, s.keep_awake_on_battery, client.state.keepAwake?.held) },
          { id: "devices" as const, label: "Devices & pairing", value: "" },
          { id: "autostart" as const, label: "Autostart", value: autostartEnabled(svc.ctx) ? "on" : "off" },
          { id: "update" as const, label: "Update Oasis", value: "" },
          { id: "back" as const, label: "Back", value: "" },
        ];
        return (
          <Box flexDirection="column">
            <Title>Machine & CLI setup</Title>
            <Pick
              items={items}
              height={8}
              render={(i, sel) => <Text bold={sel}>{i.label.padEnd(22)}<Text dimColor>{i.value}</Text></Text>}
              onSelect={(i) => {
                setMsg(undefined);
                if (i.id === "back") return onBack();
                setPage(i.id);
              }}
              onCancel={onBack}
            />
            {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
          </Box>
        );
      }
      case "readiness":
        return <Readiness client={client} onBack={back} />;
      case "clis":
        return <Clis client={client} onBack={back} />;
      case "awake":
        return (
          <Box flexDirection="column">
            <Title>Keep awake</Title>
            <Pick
              items={[
                ...AWAKE_MODES.map((m) => ({ id: m.id as string, label: `${m.label}${m.id === (s.keep_awake ?? "while_working") ? " (current)" : ""}` })),
                { id: "battery", label: `Also on battery: ${s.keep_awake_on_battery ? "on" : "off"} (toggle)` },
                { id: "back", label: "Back" },
              ]}
              render={(i) => <Text>{i.label}</Text>}
              onSelect={(i) => {
                if (i.id === "back") return back();
                if (i.id === "battery") return void set({ keep_awake_on_battery: !s.keep_awake_on_battery }, `on battery: ${s.keep_awake_on_battery ? "off" : "on"}`);
                void set({ keep_awake: i.id as KeepAwakeMode }, `keep awake: ${i.label.replace(" (current)", "")}`);
              }}
              onCancel={back}
            />
            <Text dimColor>{client.state.keepAwake ? `${client.state.keepAwake.held ? "Holding the Mac awake" : "Not holding"}: ${client.state.keepAwake.reason}` : "No keep-awake state."}</Text>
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

const AWAKE_MODES: { id: KeepAwakeMode; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "while_working", label: "While working" },
  { id: "always", label: "Always" },
];
const awakeLabel = (m: KeepAwakeMode | undefined, battery: boolean | undefined, held: boolean | undefined): string =>
  `${AWAKE_MODES.find((x) => x.id === (m ?? "while_working"))?.label ?? "While working"}${battery ? " + battery" : ""}${held ? " · held" : ""}`;
const readinessSummary = (cs: ReadinessCheck[]): string => {
  if (cs.length === 0) return "";
  const bad = cs.filter((c) => c.status !== "ok").length;
  return bad === 0 ? "all ok" : `${bad} to fix`;
};
const MARK = { ok: "[ ok ]", warn: "[warn]", fail: "[fail]" } as const;

function Readiness({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [msg, setMsg] = useState<string>();
  const checks = client.state.readiness;
  return (
    <Box flexDirection="column">
      <Title>Readiness</Title>
      {checks.length === 0 ? <Text dimColor>No checks yet.</Text> : null}
      {checks.map((c) => (
        <Box key={c.id} flexDirection="column">
          <Text color={c.status === "ok" ? "green" : c.status === "warn" ? "yellow" : "red"}>{MARK[c.status]} <Text>{c.title.padEnd(26)}</Text><Text dimColor>{c.detail}</Text></Text>
          {c.hint && c.status !== "ok" ? <Text dimColor>       {c.hint}</Text> : null}
        </Box>
      ))}
      <Pick
        items={["Check again", "Back"]}
        render={(t) => <Text>{t}</Text>}
        onSelect={async (t) => {
          if (t === "Back") return onBack();
          const a = await client.command("refresh", { what: ["readiness"] });
          setMsg(a.ok ? "checked" : a.error ?? "failed");
        }}
        onCancel={onBack}
      />
      {msg ? <Text dimColor>{msg}</Text> : null}
    </Box>
  );
}

function Clis({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [msg, setMsg] = useState<string>();
  return (
    <Box flexDirection="column">
      <Title>Agent CLIs & tools</Title>
      <Text dimColor>GitHub: {client.state.githubLogin ?? "not signed in"}</Text>
      {client.state.workerClis.map((c) => (
        <Text key={c.provider} color={c.signed_in ? "green" : "yellow"}>
          {c.provider.padEnd(14)} {c.installed ? (c.signed_in ? `signed in${c.plan ? ` (${c.plan})` : ""}` : "not signed in") : "missing"}
        </Text>
      ))}
      {client.state.tools.map((t) => (
        <Text key={t.name} color={t.installed ? "green" : "yellow"}>
          {t.name.padEnd(14)} {t.installed ? t.version ?? "installed" : "missing"}{t.simulators !== undefined ? ` · ${t.simulators} simulators` : ""}
        </Text>
      ))}
      <Box marginTop={1}>
        <Pick
          items={["Refresh", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={async (t) => {
            if (t === "Back") return onBack();
            const a = await client.command("refresh", { what: ["worker_clis", "tools"] });
            setMsg(a.ok ? "refreshed" : a.error ?? "failed");
          }}
          onCancel={onBack}
        />
      </Box>
      {msg ? <Text dimColor>{msg}</Text> : null}
    </Box>
  );
}

function Devices({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const [rows, setRows] = useState<TokenRow[]>(() => listDeviceRows(ctx));
  const [code, setCode] = useState<string>();
  const [link, setLink] = useState<{ url?: string; qr?: string[] }>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  useEffect(() => {
    void tailnetStep(ctx.runner).then((t) => setLink({ url: t.connectUrl, qr: t.qr }));
  }, [ctx]);
  const items: (TokenRow | "pair")[] = ["pair", ...rows];
  return (
    <Box flexDirection="column">
      <Title>Devices</Title>
      {link?.url ? <Text dimColor>Tailscale link: {link.url}</Text> : null}
      {link?.qr ? <Box marginBottom={1} flexDirection="column">{link.qr.map((l, i) => <Text key={i}>{l}</Text>)}</Box> : null}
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
