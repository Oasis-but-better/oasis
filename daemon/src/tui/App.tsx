// The terminal UI shell: Home and the screens. Esc goes back, `q` quits (not while typing).

import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { isSetUp } from "../cli/onboarding.ts";
import { activeDevices, listDeviceRows } from "./admin.ts";
import { Chat } from "./Chat.tsx";
import type { DaemonClient } from "./client.ts";
import { Settings } from "./Settings.tsx";
import { Setup } from "./Setup.tsx";
import { Logs, Tasks } from "./TasksLogs.tsx";
import { Workspaces } from "./Workspaces.tsx";
import { ServicesContext, useDaemon, useServices, type Services } from "./services.ts";
import { Hint, Note, Pick, TypingContext } from "./ui.tsx";

type Route = "home" | "setup" | "chat" | "workspaces" | "tasks" | "settings" | "logs";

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
  const [workspace, setWorkspace] = useState<string>();
  const home = () => setRoute("home");
  if (route === "setup") return <Setup onDone={home} onQuit={svc.exit} />;
  return <Connected route={route} setRoute={setRoute} workspace={workspace} setWorkspace={setWorkspace} home={home} />;
}

function Connected(p: { route: Route; setRoute: (r: Route) => void; workspace: string | undefined; setWorkspace: (w: string | undefined) => void; home: () => void }) {
  const svc = useServices();
  const { client, error } = useDaemon();
  const { route, home } = p;
  if (error) {
    return (
      <Box flexDirection="column">
        <Text bold>oasis · daemon not reachable</Text>
        <Note ok={false}>{error}</Note>
        <Hint>q quit. Try: oasis start</Hint>
      </Box>
    );
  }
  if (!client) return <Text dimColor>oasis · connecting to the daemon…</Text>;

  switch (route) {
    case "chat":
      return p.workspace ? <Chat client={client} workspace={p.workspace} onBack={() => p.setWorkspace(undefined)} /> : <PickWorkspace client={client} onBack={home} onPick={p.setWorkspace} />;
    case "workspaces": return <Workspaces client={client} onBack={home} />;
    case "tasks": return <Tasks client={client} onBack={home} />;
    case "settings": return <Settings client={client} onBack={home} />;
    case "logs": return <Logs client={client} onBack={home} />;
    default: {
      const s = client.state.settings;
      const devices = activeDevices(listDeviceRows(svc.ctx));
      const items: { label: string; to: Route | "quit" }[] = [
        { label: "Chat with the lead", to: "chat" },
        { label: "Workspaces", to: "workspaces" },
        { label: "Tasks", to: "tasks" },
        { label: "Settings", to: "settings" },
        { label: "Logs", to: "logs" },
        { label: "Quit", to: "quit" },
      ];
      return (
        <Box flexDirection="column">
          <Text bold>
            oasis <Text dimColor>· daemon {client.closed ? "stopped" : "running"} · {devices} device{devices === 1 ? "" : "s"} · lead {s.agent_provider ?? "-"}{s.agent_model ? `/${s.agent_model}` : ""}</Text>
          </Text>
          <Box marginTop={1}>
            <Pick items={items} render={(i, sel) => <Text bold={sel}>{i.label}</Text>} onSelect={(i) => (i.to === "quit" ? svc.exit() : p.setRoute(i.to))} />
          </Box>
          <Hint>Up/Down, Enter, Esc back, q quit</Hint>
        </Box>
      );
    }
  }
}

function PickWorkspace({ client, onBack, onPick }: { client: DaemonClient; onBack: () => void; onPick: (id: string) => void }) {
  const list = client.state.workspaces.filter((w) => !w.archived);
  return (
    <Box flexDirection="column">
      <Text bold>Chat with the lead: which workspace?</Text>
      <Pick items={list} empty="No workspace yet. Create one under Workspaces." render={(w, sel) => <Text bold={sel}>{w.name}</Text>} onSelect={(w) => onPick(w.id)} onCancel={onBack} />
    </Box>
  );
}
