// The TUI shell: a left nav of nine screens, the screen, the output pane of the last job, and the key legend.
// Global keys: 1-9 or Tab / Shift+Tab switch screens, q quits. They stay quiet while a field or a question has the keyboard.

import { Box, Text, useInput } from "ink";
import { useCallback, useMemo, useState } from "react";
import { daemonRunning } from "../cli/daemonctl.ts";
import { Agents } from "./screens/Agents.tsx";
import { Logs } from "./screens/Logs.tsx";
import { Overview } from "./screens/Overview.tsx";
import { Pairing } from "./screens/Pairing.tsx";
import { Power } from "./screens/Power.tsx";
import { Setup } from "./screens/Setup.tsx";
import { Skills } from "./screens/Skills.tsx";
import { Update } from "./screens/Update.tsx";
import { Workspaces } from "./screens/Workspaces.tsx";
import { ServicesContext, useJob, useServices, type Services } from "./services.ts";
import { ACCENT, Legend, ModalContext, Output, useFree } from "./ui.tsx";

export const SCREENS = [
  { id: "overview", name: "Overview", View: Overview },
  { id: "setup", name: "Setup", View: Setup },
  { id: "workspaces", name: "Workspaces", View: Workspaces },
  { id: "agents", name: "Agents", View: Agents },
  { id: "update", name: "Update", View: Update },
  { id: "skills", name: "Skills", View: Skills },
  { id: "power", name: "Power", View: Power },
  { id: "pairing", name: "Pairing", View: Pairing },
  { id: "logs", name: "Logs", View: Logs },
] as const;

export type ScreenId = (typeof SCREENS)[number]["id"];

export function App({ services, initial = "overview", onScreen }: { services: Services; initial?: ScreenId; onScreen?: (s: ScreenId) => void }) {
  const [depth, setDepth] = useState(0);
  const open = useCallback(() => {
    setDepth((d) => d + 1);
    return () => setDepth((d) => d - 1);
  }, []);
  const modal = useMemo(() => ({ depth, open }), [depth, open]);
  return (
    <ServicesContext.Provider value={services}>
      <ModalContext.Provider value={modal}>
        <Shell initial={initial} {...(onScreen ? { onScreen } : {})} />
      </ModalContext.Provider>
    </ServicesContext.Provider>
  );
}

function Shell({ initial, onScreen }: { initial: ScreenId; onScreen?: (s: ScreenId) => void }) {
  const svc = useServices();
  const job = useJob();
  const [index, setIndexRaw] = useState(Math.max(0, SCREENS.findIndex((s) => s.id === initial)));
  const setIndex = (i: number) => {
    const n = (i + SCREENS.length) % SCREENS.length;
    setIndexRaw(n);
    onScreen?.(SCREENS[n]!.id);
  };
  const free = useModalFree();
  useInput(
    (input, key) => {
      if (input === "q") return svc.exit();
      const n = Number(input);
      if (Number.isInteger(n) && n >= 1 && n <= SCREENS.length) return setIndex(n - 1);
      if (key.tab) return setIndex(index + (key.shift ? -1 : 1));
    },
    { isActive: free },
  );
  const screen = SCREENS[index]!;
  const running = daemonRunning(svc.ctx);
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold>oasis</Text>
        <Text dimColor>  {svc.ctx.version}  </Text>
        <Text {...(running ? { color: "green" } : { dimColor: true })}>{running ? "daemon running" : "daemon stopped"}</Text>
        {job.status === "running" ? <Text color={ACCENT}>  running: {job.title}</Text> : null}
      </Box>
      <Box marginTop={1}>
        <Box flexDirection="column" width={16} flexShrink={0} marginRight={2}>
          {SCREENS.map((s, i) => (
            <Text key={s.id} {...(i === index ? { color: ACCENT, bold: true } : {})}>
              {i === index ? "> " : "  "}
              <Text dimColor={i !== index}>{i + 1}</Text> {s.name}
            </Text>
          ))}
        </Box>
        <Box flexDirection="column" flexGrow={1}>
          <screen.View key={screen.id} />
          <Output height={screen.id === "logs" ? 4 : 8} />
        </Box>
      </Box>
      <Box marginTop={1}>
        <Legend keys={[["1-9", "screen"], ["Tab", "next"], ["Up/Down", "select"], ["q", "quit"]]} />
      </Box>
    </Box>
  );
}

function useModalFree(): boolean {
  const job = useJob();
  // A pending question owns the keyboard; the prompt widget counts itself, this covers the frame before it mounts.
  return useFree() && job.prompt === undefined;
}
