// Terminal UI shell: setup and Mac/workspace management (no agent flows).

import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { isSetUp } from "../cli/onboarding.ts";
import { activeDevices, listDeviceRows } from "./admin.ts";
import { Settings } from "./Settings.tsx";
import { Setup } from "./Setup.tsx";
import { Workspaces } from "./Workspaces.tsx";
import { ServicesContext, useDaemon, useServices, type Services } from "./services.ts";
import { Hint, Note, Pick, TypingContext } from "./ui.tsx";

type Route = "home" | "setup" | "workspaces" | "settings" | "pair";

export function App({ services, initial }: { services: Services; initial?: Route }) {
  const typing = useRef(0);
  useInput((input) => {
    if (input === "q" && typing.current === 0) services.exit();
  });
  return (
    <ServicesContext.Provider value={services}>
      <TypingContext.Provider value={typing}>
        <Shell initial={initial ?? (isSetUp(services.ctx) ? "home" : "setup")} />
      </TypingContext.Provider>
    </ServicesContext.Provider>
  );
}

function Shell({ initial }: { initial: Route }) {
  const svc = useServices();
  const [route, setRoute] = useState<Route>(initial);
  const home = () => setRoute("home");
  if (route === "setup") return <Setup onDone={home} onQuit={svc.exit} />;
  return <Connected route={route} setRoute={setRoute} home={home} />;
}

function Connected(p: { route: Route; setRoute: (r: Route) => void; home: () => void }) {
  const svc = useServices();
  const { client, error } = useDaemon();
  const { route, home } = p;
  if (error) {
    return (
      <Box flexDirection="column">
        <Text bold>oasis · daemon not reachable</Text>
        <Note ok={false}>{error}</Note>
        <Hint>q quit · Try: oasis start</Hint>
      </Box>
    );
  }
  if (!client) return <Text dimColor>oasis · connecting to the daemon…</Text>;

  switch (route) {
    case "workspaces": return <Workspaces client={client} onBack={home} />;
    case "settings": return <Settings client={client} onBack={home} />;
    case "pair": return <Settings client={client} initialPage="devices" onBack={home} />;
    default: {
      const devices = activeDevices(listDeviceRows(svc.ctx));
      const m = client.state.machine;
      const root = m?.workspace_root ?? svc.ctx.paths.workspaces;
      const warnCount = client.state.readiness.filter((c) => c.status !== "ok").length;
      const items: { label: string; detail?: string; to: Route | "quit" }[] = [
        { label: "Workspaces", detail: `${client.state.workspaces.length} total`, to: "workspaces" },
        { label: "Settings", detail: warnCount > 0 ? `${warnCount} readiness item${warnCount === 1 ? "" : "s"} to check` : "Machine, CLIs, quotas & merge defaults", to: "settings" },
        { label: "Pair device", detail: "Tailscale QR & 6-digit code", to: "pair" },
        { label: "Run setup wizard", to: "setup" },
        { label: "Quit", to: "quit" },
      ];
      return (
        <Box flexDirection="column">
          <Text bold>
            oasis{m?.name ? ` · ${m.name}` : ""}{" "}
            <Text dimColor>
              · daemon {client.closed ? "reconnecting…" : "running"} · {client.state.workspaces.length} workspaces · {devices} device{devices === 1 ? "" : "s"}
            </Text>
          </Text>
          <Text dimColor>
            Workspace Home: {root}
            {client.state.githubLogin ? ` · GitHub: @${client.state.githubLogin}` : ""}
            {m?.tailnet ? ` · ${m.tailnet}` : ""}
          </Text>
          <Box marginTop={1}>
            <Pick
              items={items}
              render={(i, sel) => (
                <Text bold={sel}>
                  {i.label.padEnd(20)}
                  {i.detail ? <Text dimColor>{i.detail}</Text> : null}
                </Text>
              )}
              onSelect={(i) => (i.to === "quit" ? svc.exit() : p.setRoute(i.to))}
            />
          </Box>
          <Hint>↑/↓ move · →/Enter open · q quit</Hint>
        </Box>
      );
    }
  }
}
