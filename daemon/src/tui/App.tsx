// Terminal UI shell: three lanes (Machine, Workspace, Inbox) plus Settings and the first-run setup.
// Keys: 1 Machine · 2 Workspace · 3 Inbox · s Settings · w workspace picker · q quit (never while a text field has focus).

import { Box, Text, useInput } from "ink";
import { useContext, useRef, useState } from "react";
import { isSetUp } from "../cli/onboarding.ts";
import type { Workspace } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";
import { InboxLane } from "./Inbox.tsx";
import { MachineLane } from "./Machine.tsx";
import { Settings, type SettingsPage } from "./Settings.tsx";
import { Setup } from "./Setup.tsx";
import { Workspaces } from "./Workspaces.tsx";
import { WorkspaceLane as WorkspaceLaneView } from "./workspace/Lane.tsx";
import { ServicesContext, useDaemon, useServices, type Services } from "./services.ts";
import { Hint, Note, Pick, Title, TypingContext } from "./ui.tsx";

export type Lane = "machine" | "workspace" | "inbox";
type Route = "setup" | Lane | "settings" | "pair";

const LANE_NAMES: Record<Lane, string> = { machine: "Machine", workspace: "Workspace", inbox: "Inbox" };
const LANE_KEYS: Record<string, Lane> = { "1": "machine", "2": "workspace", "3": "inbox" };

export function App({ services, initial }: { services: Services; initial?: Route }) {
  const typing = useRef(0);
  useInput((input) => {
    if (input === "q" && typing.current === 0) services.exit();
  });
  return (
    <ServicesContext.Provider value={services}>
      <TypingContext.Provider value={typing}>
        <Shell initial={initial ?? (isSetUp(services.ctx) ? "machine" : "setup")} />
      </TypingContext.Provider>
    </ServicesContext.Provider>
  );
}

type Screen = { k: "setup" } | { k: "lane" } | { k: "settings"; page: SettingsPage } | { k: "picker" };

function Shell({ initial }: { initial: Route }) {
  const svc = useServices();
  const [lane, setLane] = useState<Lane>(initial === "workspace" || initial === "inbox" ? initial : "machine");
  const [screen, setScreen] = useState<Screen>(
    initial === "setup" ? { k: "setup" }
    : initial === "settings" ? { k: "settings", page: "menu" }
    : initial === "pair" ? { k: "settings", page: "devices" }
    : { k: "lane" },
  );
  const [wsId, setWsId] = useState<string>();
  const toLane = () => setScreen({ k: "lane" });
  if (screen.k === "setup") {
    return <Setup onDone={() => { setLane("machine"); toLane(); }} onQuit={svc.exit} />;
  }
  return (
    <Connected
      lane={lane}
      setLane={(l) => { setLane(l); toLane(); }}
      screen={screen}
      setScreen={setScreen}
      wsId={wsId}
      setWsId={setWsId}
    />
  );
}

/** Unread threads per workspace, from `snapshot.threads` when the daemon sends it; zero otherwise. */
export function unreadCounts(client: DaemonClient): (workspaceId: string) => number {
  return (id) => client.state.threads.filter((t) => t.workspace === id && t.unread > 0).length;
}

/** The Workspace lane for the current workspace; the workspace list when none is picked. */
export function WorkspaceLane({ client, workspace, onBack }: { client: DaemonClient; workspace: Workspace | undefined; onBack: () => void }) {
  return workspace ? <WorkspaceLaneView client={client} workspace={workspace} onBack={onBack} /> : <Workspaces client={client} onBack={onBack} />;
}

function Connected(p: {
  lane: Lane;
  setLane: (l: Lane) => void;
  screen: Screen;
  setScreen: (s: Screen) => void;
  wsId: string | undefined;
  setWsId: (id: string) => void;
}) {
  const typing = useContext(TypingContext);
  const { client, error } = useDaemon();
  const { lane, screen } = p;
  const [openThreadId, setOpenThreadId] = useState<string>();

  useInput((input) => {
    if (typing.current > 0) return;
    const to = LANE_KEYS[input];
    if (to) return p.setLane(to);
    if (input === "s" && screen.k !== "settings") return p.setScreen({ k: "settings", page: "menu" });
    if (input === "w" && screen.k !== "picker" && client) return p.setScreen({ k: "picker" });
  });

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

  const live = client.state.workspaces.filter((w) => !w.archived);
  const workspace = live.find((w) => w.id === p.wsId) ?? live[0];
  const openThread = lane === "inbox" && screen.k === "lane" && openThreadId
    ? client.state.threads.find((t) => t.id === openThreadId)
    : undefined;
  const headerWorkspace = openThread
    ? (client.state.workspaces.find((w) => w.id === openThread.workspace) ?? workspace)
    : workspace;
  const unread = unreadCounts(client);
  const back = () => p.setScreen({ k: "lane" });

  const header = (
    <Box flexDirection="column" marginBottom={1}>
      <Text>
        <Text bold>oasis</Text>
        {(["machine", "workspace", "inbox"] as const).map((l, i) => (
          <Text key={l} bold={l === lane && screen.k === "lane"} color={l === lane && screen.k === "lane" ? "cyan" : undefined} dimColor={l !== lane || screen.k !== "lane"}>
            {"  "}{i + 1} {LANE_NAMES[l]}
          </Text>
        ))}
        <Text dimColor>  s Settings</Text>
      </Text>
      <Text dimColor>
        {screen.k === "settings" ? "Settings" : screen.k === "picker" ? "Switch workspace" : LANE_NAMES[lane]} · workspace: {headerWorkspace ? headerWorkspace.name : "none"}
        {client.closed ? " · reconnecting…" : ""}
      </Text>
    </Box>
  );

  const body = (() => {
    if (screen.k === "settings") {
      return (
        <Settings
          key={screen.page}
          client={client}
          initialPage={screen.page}
          onBack={back}
          onSetup={() => p.setScreen({ k: "setup" })}
        />
      );
    }
    if (screen.k === "picker") {
      return (
        <Box flexDirection="column">
          <Title>Workspaces</Title>
          <Pick
            items={live}
            match={(w) => w.name}
            empty="(no workspaces yet)"
            render={(w, sel) => {
              const n = unread(w.id);
              return (
                <Text bold={sel}>
                  {w.name.padEnd(22)}
                  <Text dimColor>{w.id === workspace?.id ? "current  " : ""}</Text>
                  {n > 0 ? <Text color="cyan">{n} unread</Text> : <Text dimColor>0 unread</Text>}
                </Text>
              );
            }}
            onSelect={(w) => {
              p.setWsId(w.id);
              p.setLane("workspace");
            }}
            onCancel={back}
          />
          <Hint>→/Enter pick · / filter · ←/Esc back</Hint>
        </Box>
      );
    }
    switch (lane) {
      case "machine":
        return (
          <MachineLane
            client={client}
            unread={unread}
            onOpenWorkspace={(id) => { p.setWsId(id); p.setLane("workspace"); }}
            onNewWorkspace={() => p.setLane("workspace")}
            onPair={() => p.setScreen({ k: "settings", page: "devices" })}
            onSettings={() => p.setScreen({ k: "settings", page: "menu" })}
          />
        );
      case "workspace":
        return <WorkspaceLane client={client} workspace={workspace} onBack={() => p.setLane("machine")} />;
      case "inbox":
        return (
          <Box flexDirection="column">
            <InboxLane client={client} workspace={workspace} onOpenThread={setOpenThreadId} />
            <Hint>1/2/3 lanes · w switch workspace · s settings · q quit</Hint>
          </Box>
        );
    }
  })();

  return (
    <Box flexDirection="column">
      {header}
      {body}
    </Box>
  );
}
