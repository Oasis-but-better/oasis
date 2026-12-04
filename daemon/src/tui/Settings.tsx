// Settings screen in the TUI (key `s`; the Machine lane opens the Devices page for pairing): readiness, Agent Quotas & CLIs, keep awake, GitHub merge defaults, profile, devices/QR, autostart, update.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Box, Text, useInput } from "ink";
import { Fragment, useEffect, useState, type ReactElement } from "react";
import { daemonRunning, portOf, readPid, restartDaemon, stopDaemon } from "../cli/daemonctl.ts";
import { autostartEnabled, autostartOff, autostartOn } from "../cli/launchd.ts";
import { pairRevoke } from "../cli/pair.ts";
import { decideTerminal, setTerminal, terminalAccess } from "../cli/terminal.ts";
import { liveSlot, readState } from "../cli/slots.ts";
import { tailnetStep, type TailnetStepResult } from "../cli/tailnetStep.ts";
import { updateDaemon } from "../cli/update.ts";
import type { CommandArgs, KeepAwakeMode, MergeMethod, PlanLimit, ReadinessCheck, WorkerProvider } from "../contract/index.ts";
import type { TerminalNodeRow, TokenRow } from "../store/index.ts";
import { activeDevices, listDeviceRows } from "./admin.ts";
import type { DaemonClient } from "./client.ts";
import { useServices } from "./services.ts";
import { Hint, Note, Pick, TextField, Title } from "./ui.tsx";

export type SettingsPage = "menu" | "readiness" | "clis" | "awake" | "github" | "profile" | "devices" | "terminal" | "autostart" | "daemon" | "update";

export function Settings({ client, onBack, onSetup, initialPage = "menu" }: { client: DaemonClient; onBack: () => void; onSetup?: () => void; initialPage?: SettingsPage }) {
  const svc = useServices();
  const [page, setPage] = useState<SettingsPage>(initialPage);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const s = client.state.settings;
  const back = () => (initialPage !== "menu" ? onBack() : setPage("menu"));
  const set = async (args: CommandArgs<"settings.update">, done: string) => {
    const a = await client.command("settings.update", args);
    setMsg({ ok: a.ok, text: a.ok ? done : a.error ?? "failed" });
    if (a.ok) back();
  };

  const view = ((): ReactElement => {
    switch (page) {
      case "menu": {
        const signedIn = client.state.workerClis.filter((c) => c.signed_in).length;
        const devCount = activeDevices(listDeviceRows(svc.ctx));
        const items = [
          { id: "readiness" as const, label: "Readiness", value: readinessSummary(client.state.readiness) },
          { id: "clis" as const, label: "Agent Quotas & CLIs", value: `${signedIn} signed in` },
          { id: "awake" as const, label: "Keep awake", value: awakeLabel(s.keep_awake, s.keep_awake_on_battery, client.state.keepAwake?.held) },
          { id: "github" as const, label: "GitHub merge defaults", value: mergeLabel(s.merge_method, s.delete_branch) },
          { id: "profile" as const, label: "Profile & folders", value: s.user_name ?? svc.ctx.paths.workspaces },
          { id: "devices" as const, label: "Devices & pairing", value: `${devCount} active` },
          { id: "terminal" as const, label: "iPhone terminal", value: terminalLabel(terminalAccess(svc.ctx)) },
          { id: "autostart" as const, label: "Autostart", value: autostartEnabled(svc.ctx) ? "on" : "off" },
          { id: "daemon" as const, label: "Daemon & logs", value: daemonRunning(svc.ctx) ? `pid ${readPid(svc.ctx)} · :${portOf(svc.ctx)}` : "stopped" },
          { id: "update" as const, label: "Update Oasis", value: svc.ctx.version },
          ...(onSetup ? [{ id: "setup" as const, label: "Run setup wizard", value: "" }] : []),
          { id: "back" as const, label: "Back", value: "" },
        ];
        return (
          <Box flexDirection="column">
            <Title>Settings</Title>
            <Pick
              items={items}
              height={12}
              render={(i, sel) => <Text bold={sel}>{i.label.padEnd(24)}<Text dimColor>{i.value}</Text></Text>}
              onSelect={(i) => {
                setMsg(undefined);
                if (i.id === "back") return onBack();
                if (i.id === "setup") return onSetup?.();
                setPage(i.id);
              }}
              onCancel={onBack}
            />
            {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
            <Hint>→/Enter open · ←/Esc back</Hint>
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
                ...AWAKE_MODES.map((m) => ({ id: m.id as string, label: `${m.label}${m.id === awakeMode(s.keep_awake) ? " (current)" : ""}` })),
                ...AWAKE_HOURS.map((h) => ({ id: `timed:${h}`, label: `For ${h} hour${h === 1 ? "" : "s"}` })),
                { id: "battery", label: `Also on battery: ${s.keep_awake_on_battery ? "on" : "off"} (toggle)` },
                { id: "back", label: "Back" },
              ]}
              render={(i) => <Text>{i.label}</Text>}
              onSelect={(i) => {
                if (i.id === "back") return back();
                if (i.id === "battery") return void set({ keep_awake_on_battery: !s.keep_awake_on_battery }, `on battery: ${s.keep_awake_on_battery ? "off" : "on"}`);
                if (i.id.startsWith("timed:")) return void set({ keep_awake: "timed", keep_awake_minutes: Number(i.id.slice(6)) * 60 }, `keep awake: ${i.label}`);
                void set({ keep_awake: i.id as KeepAwakeMode }, `keep awake: ${i.label.replace(" (current)", "")}`);
              }}
              onCancel={back}
            />
            <Text dimColor>{client.state.keepAwake ? `${client.state.keepAwake.held ? "Holding the Mac awake" : "Not holding"}: ${client.state.keepAwake.reason}` : "No keep-awake state."}</Text>
          </Box>
        );
      case "github":
        return (
          <Box flexDirection="column">
            <Title>GitHub merge defaults</Title>
            <Pick
              items={[
                ...MERGE_METHODS.map((m) => ({ id: m.id as string, label: `${m.label}${m.id === (s.merge_method ?? "squash") ? " (current)" : ""}` })),
                { id: "delete_branch", label: `Delete branch after merge: ${s.delete_branch !== false ? "on" : "off"} (toggle)` },
                { id: "back", label: "Back" },
              ]}
              render={(i) => <Text>{i.label}</Text>}
              onSelect={(i) => {
                if (i.id === "back") return back();
                if (i.id === "delete_branch") {
                  const next = s.delete_branch === false;
                  return void set({ delete_branch: next }, `delete branch after merge: ${next ? "on" : "off"}`);
                }
                void set({ merge_method: i.id as MergeMethod }, `merge method: ${i.id}`);
              }}
              onCancel={back}
            />
          </Box>
        );
      case "profile":
        return <Profile client={client} onBack={back} onSaved={(t) => setMsg({ ok: true, text: t })} />;
      case "devices":
        return <Devices onBack={back} />;
      case "terminal":
        return <TerminalAccessPage onBack={back} />;
      case "autostart":
        return <Autostart onBack={back} />;
      case "daemon":
        return <DaemonLogs onBack={back} />;
      case "update":
        return <Update onBack={back} />;
    }
  })();
  return <Fragment key={page}>{view}</Fragment>;
}

const AWAKE_MODES: { id: KeepAwakeMode; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "always", label: "Always" },
];
const AWAKE_HOURS = [1, 4, 8] as const;
const awakeMode = (m: KeepAwakeMode | undefined): KeepAwakeMode => (!m || m === "while_working" ? "always" : m);
const MERGE_METHODS: { id: MergeMethod; label: string }[] = [
  { id: "squash", label: "Squash and merge" },
  { id: "merge", label: "Create a merge commit" },
  { id: "rebase", label: "Rebase and merge" },
];
const awakeLabel = (m: KeepAwakeMode | undefined, battery: boolean | undefined, held: boolean | undefined): string =>
  `${AWAKE_MODES.find((x) => x.id === awakeMode(m))?.label ?? "Timed"}${battery ? " + battery" : ""}${held ? " · held" : ""}`;
const mergeLabel = (m: MergeMethod | undefined, del: boolean | undefined): string =>
  `${m ?? "squash"}${del === false ? "" : " · delete branch"}`;
const readinessSummary = (cs: ReadinessCheck[]): string => {
  if (cs.length === 0) return "";
  const bad = cs.filter((c) => c.status !== "ok").length;
  return bad === 0 ? "all ok" : `${bad} to fix`;
};
const terminalLabel = (a: { enabled: boolean; nodes: TerminalNodeRow[] }): string => {
  const waiting = a.nodes.filter((n) => n.status === "pending").length;
  return `${a.enabled ? "on" : "off"}${waiting > 0 ? ` · ${waiting} waiting` : ""}`;
};
const MARK = { ok: "[ ok ]", warn: "[warn]", fail: "[fail]" } as const;

function Profile({ client, onBack, onSaved }: { client: DaemonClient; onBack: () => void; onSaved: (msg: string) => void }) {
  const { ctx } = useServices();
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState<string>();
  const s = client.state.settings;
  const root = client.state.machine?.workspace_root ?? ctx.paths.workspaces;
  if (editing) {
    return (
      <Box flexDirection="column">
        <Title>Display name</Title>
        <TextField
          label="Name (empty clears):"
          initial={s.user_name ?? ""}
          onCancel={() => setEditing(false)}
          onSubmit={async (v) => {
            const a = await client.command("settings.update", { user_name: v.trim() });
            if (a.ok) {
              onSaved(v.trim() ? `name: ${v.trim()}` : "display name cleared");
              onBack();
            } else {
              setErr(a.error ?? "failed");
            }
          }}
        />
        {err ? <Note ok={false}>{err}</Note> : null}
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      <Title>Profile & folders</Title>
      <Text>Display name:   <Text dimColor>{s.user_name ?? "not set"}</Text></Text>
      <Text>Workspace Home: <Text dimColor>{root}</Text></Text>
      <Text>Oasis root:     <Text dimColor>{ctx.paths.root}</Text></Text>
      <Box marginTop={1}>
        <Pick
          items={["Set display name", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={(t) => (t === "Back" ? onBack() : setEditing(true))}
          onCancel={onBack}
        />
      </Box>
    </Box>
  );
}

function Readiness({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [msg, setMsg] = useState<string>();
  const checks = client.state.readiness;
  return (
    <Box flexDirection="column">
      <Title>Readiness</Title>
      {checks.length === 0 ? <Text dimColor>No checks yet.</Text> : null}
      {checks.map((c) => (
        <Box key={c.id} flexDirection="column">
          <Text color={c.status === "ok" ? "green" : c.status === "warn" ? "yellow" : "red"}>
            {MARK[c.status]} <Text>{c.title.padEnd(24)}</Text><Text dimColor>{c.detail}</Text>
          </Text>
          {c.hint && c.status !== "ok" ? <Text dimColor>       {c.hint}</Text> : null}
        </Box>
      ))}
      <Box marginTop={1}>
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
      </Box>
      {msg ? <Text dimColor>{msg}</Text> : null}
    </Box>
  );
}

function formatLimitLine(l: PlanLimit): string {
  const head = [l.provider, l.group, l.plan].filter(Boolean).join(" · ");
  const wins = l.windows.map((w) => `${w.window} ${Math.round(w.used * 100)}%`).join(" · ");
  return `${head.padEnd(32)} ${wins}`;
}

function Clis({ client, onBack }: { client: DaemonClient; onBack: () => void }) {
  const [msg, setMsg] = useState<string>();
  const [editHome, setEditHome] = useState<WorkerProvider>();
  const homes = client.state.settings.worker_homes ?? {};

  if (editHome) {
    return (
      <Box flexDirection="column">
        <Title>Config folder for {editHome}</Title>
        <TextField
          label="Path (~/... or /..., empty resets):"
          initial={homes[editHome] ?? ""}
          onCancel={() => setEditHome(undefined)}
          onSubmit={async (v) => {
            const d = v.trim();
            const a = await client.command("settings.update", { worker_homes: { [editHome]: d === "" ? null : d } });
            setMsg(a.ok ? `${editHome} config ${d ? `set to ${d}` : "reset"}` : a.error ?? "failed");
            setEditHome(undefined);
          }}
        />
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Title>Agent Quotas & CLIs</Title>
      <Text dimColor>GitHub: {client.state.githubLogin ? `@${client.state.githubLogin}` : "not signed in"}</Text>
      {client.state.workerClis.map((c) => {
        const who = [c.email ?? c.account, c.plan].filter(Boolean).join(" · ");
        return (
          <Text key={c.provider} color={c.signed_in ? "green" : "yellow"}>
            {c.provider.padEnd(13)} {c.installed ? (c.signed_in ? `signed in${who ? ` (${who})` : ""}` : "not signed in") : "missing"}
            {homes[c.provider] ? <Text dimColor>  [{homes[c.provider]}]</Text> : null}
          </Text>
        );
      })}
      {client.state.planLimits.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Quotas</Text>
          {client.state.planLimits.map((l) => (
            <Text key={`${l.provider}:${l.group ?? ""}`}>{formatLimitLine(l)}</Text>
          ))}
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        <Text bold>Dev tools</Text>
        {client.state.tools.map((t) => (
          <Text key={t.name} color={t.installed ? "green" : "yellow"}>
            {t.name.padEnd(13)} {t.installed ? t.version ?? "installed" : "missing"}{t.simulators !== undefined ? ` · ${t.simulators} simulators` : ""}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Pick
          items={["Refresh", "Claude config folder", "Codex config folder", "Back"]}
          render={(t) => <Text>{t}</Text>}
          onSelect={async (t) => {
            if (t === "Back") return onBack();
            if (t === "Claude config folder") return setEditHome("claude-code");
            if (t === "Codex config folder") return setEditHome("codex");
            const a = await client.command("refresh", { what: ["worker_clis", "tools", "limits"] });
            setMsg(a.ok ? "refreshed" : a.error ?? "failed");
          }}
          onCancel={onBack}
        />
      </Box>
      {msg ? <Text dimColor>{msg}</Text> : null}
    </Box>
  );
}

function QrView({ tail, onBack }: { tail: TailnetStepResult; onBack: () => void }) {
  useInput((_input, key) => {
    if (key.return || key.escape || key.leftArrow) onBack();
  });
  return (
    <Box flexDirection="column">
      <Title>Pair via Tailscale QR</Title>
      {tail.qr ? (
        <Box flexDirection="column">{tail.qr.map((l, i) => <Text key={i}>{l}</Text>)}</Box>
      ) : (
        <Text color="yellow">{tail.lines[0] ?? "Tailscale is not connected."}</Text>
      )}
      {tail.connectUrl ? <Text dimColor>{tail.connectUrl}</Text> : null}
      <Hint>←/Esc/Enter back</Hint>
    </Box>
  );
}

function Devices({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const [rows, setRows] = useState<TokenRow[]>(() => listDeviceRows(ctx));
  const [showQr, setShowQr] = useState(false);
  const [tail, setTail] = useState<TailnetStepResult>();
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  useEffect(() => {
    void tailnetStep(ctx.runner, portOf(ctx)).then(setTail);
  }, [ctx]);

  if (showQr && tail) return <QrView tail={tail} onBack={() => setShowQr(false)} />;

  type DevItem = { kind: "qr" } | { kind: "row"; row: TokenRow };
  const items: DevItem[] = [{ kind: "qr" }, ...rows.map((row) => ({ kind: "row" as const, row }))];

  return (
    <Box flexDirection="column">
      <Title>Devices & pairing</Title>
      <Text dimColor>{tail?.connectUrl ? `Tailscale link: ${tail.connectUrl}` : "Tailscale: not connected"}</Text>
      <Box marginTop={1}>
        <Pick
          items={items}
          height={10}
          match={(item) => (item.kind === "row" ? item.row.device : "")}
          render={(item, sel) => {
            if (item.kind === "qr") return <Text bold={sel}>+ Show Tailscale QR code</Text>;
            const r = item.row;
            return (
              <Text bold={sel} dimColor={r.revoked_at !== null}>
                {r.device.padEnd(16)}{r.hash.slice(0, 12)}  {r.created_at.slice(0, 10)}{r.revoked_at ? "  revoked" : ""}
              </Text>
            );
          }}
          onSelect={(item) => {
            setMsg(undefined);
            if (item.kind === "qr") return setShowQr(true);
            if (item.row.revoked_at) return;
            const out = pairRevoke(ctx, item.row.hash);
            setMsg({ ok: out.ok, text: out.message });
            setRows(listDeviceRows(ctx));
          }}
          onCancel={onBack}
        />
      </Box>
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>→/Enter on a device revokes it · / filter · ←/Esc back</Hint>
    </Box>
  );
}

function TerminalAccessPage({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const [access, setAccess] = useState(() => terminalAccess(ctx));
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  useEffect(() => {
    const t = setInterval(() => setAccess(terminalAccess(ctx)), 2000);
    return () => clearInterval(t);
  }, [ctx]);

  type Item = { kind: "toggle" } | { kind: "node"; node: TerminalNodeRow } | { kind: "back" };
  const items: Item[] = [{ kind: "toggle" }, ...access.nodes.map((node) => ({ kind: "node" as const, node })), { kind: "back" }];

  return (
    <Box flexDirection="column">
      <Title>iPhone terminal: {access.enabled ? "on" : "off"}</Title>
      <Text dimColor>An approved iPhone can run any command on this Mac as you.</Text>
      <Box marginTop={1}>
        <Pick
          items={items}
          height={10}
          render={(i, sel) => {
            if (i.kind === "toggle") return <Text bold={sel}>{access.enabled ? "Turn off" : "Turn on"}</Text>;
            if (i.kind === "back") return <Text bold={sel}>Back</Text>;
            const n = i.node;
            return (
              <Text bold={sel} color={n.status === "pending" ? "yellow" : n.status === "approved" ? "green" : undefined} dimColor={n.status === "revoked"}>
                {n.name.padEnd(20)} {n.status.padEnd(9)} {n.node}  {n.status === "approved" ? "→ revoke" : "→ approve"}
              </Text>
            );
          }}
          onSelect={(i) => {
            if (i.kind === "back") return onBack();
            const out = i.kind === "toggle"
              ? setTerminal(ctx, !access.enabled)
              : decideTerminal(ctx, i.node.node, i.node.status === "approved" ? "revoked" : "approved");
            setMsg({ ok: out.ok, text: out.message });
            setAccess(terminalAccess(ctx));
          }}
          onKey={(input, i) => {
            if (input !== "x" || i?.kind !== "node") return false;
            const out = decideTerminal(ctx, i.node.node, "revoked");
            setMsg({ ok: out.ok, text: out.message });
            setAccess(terminalAccess(ctx));
            return true;
          }}
          onCancel={onBack}
        />
      </Box>
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>→/Enter approve or revoke · x deny · ←/Esc back</Hint>
    </Box>
  );
}

function tailDaemonLog(path: string, count = 10): string[] {
  try {
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    return lines.slice(-count).map((l) => (l.length > 100 ? `${l.slice(0, 99)}…` : l));
  } catch {
    return [];
  }
}

function DaemonLogs({ onBack }: { onBack: () => void }) {
  const { ctx } = useServices();
  const logFile = join(ctx.paths.logs, "daemon.log");
  const [lines, setLines] = useState<string[]>(() => tailDaemonLog(logFile));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  const up = daemonRunning(ctx);
  const pid = readPid(ctx);
  const slot = liveSlot(ctx.paths);

  return (
    <Box flexDirection="column">
      <Title>Daemon & logs</Title>
      <Text>Status: <Text color={up ? "green" : "red"}>{up ? `running (pid ${pid}, port ${portOf(ctx)})` : "stopped"}</Text></Text>
      <Text dimColor>Version {ctx.version}{slot ? ` · slot ${slot}` : ""} · log {logFile}</Text>
      <Box marginTop={1} flexDirection="column">
        {lines.length === 0 ? <Text dimColor>(no daemon log output yet)</Text> : lines.map((l, i) => <Text key={i} dimColor>{l}</Text>)}
      </Box>
      <Box marginTop={1}>
        {busy ? <Text dimColor>restarting daemon…</Text> : (
          <Pick
            items={["Restart daemon", "Refresh logs", "Back"]}
            render={(t) => <Text>{t}</Text>}
            onSelect={async (t) => {
              if (t === "Back") return onBack();
              if (t === "Refresh logs") {
                setLines(tailDaemonLog(logFile));
                return setMsg(undefined);
              }
              setBusy(true);
              const r = await restartDaemon(ctx);
              setBusy(false);
              setMsg({ ok: r.ok, text: r.message });
              setLines(tailDaemonLog(logFile));
            }}
            onCancel={onBack}
          />
        )}
      </Box>
      {msg ? <Note ok={msg.ok}>{msg.text}</Note> : null}
      <Hint>→/Enter select · ←/Esc back</Hint>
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
  const appState = readState(ctx.paths);
  const slot = liveSlot(ctx.paths);
  return (
    <Box flexDirection="column">
      <Title>Update Oasis</Title>
      <Text dimColor>Version {ctx.version}{appState.commit ? ` · build ${appState.commit.slice(0, 7)} (slot ${slot ?? "-"})` : ""}</Text>
      <Text dimColor>Builds the newest commit into the idle slot, swaps it in and restarts the daemon.</Text>
      <Box marginTop={1}>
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
      </Box>
      {state.text ? <Note ok={state.ok}>{state.text}</Note> : null}
    </Box>
  );
}
