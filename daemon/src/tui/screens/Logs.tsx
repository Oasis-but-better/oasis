// Logs: follow the daemon log (`oasis logs --follow`), newest lines at the bottom.

import { Box, Text } from "ink";
import { join } from "node:path";
import { useEffect, useState } from "react";
import { runLogs } from "../../cli/logs.ts";
import { useServices } from "../services.ts";
import { ActionList, Dim, Legend, Title, useKeys, useScreenSize, type Action } from "../ui.tsx";

const KEEP = 1000;

export function Logs() {
  const svc = useServices();
  const size = useScreenSize();
  const [lines, setLines] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    let stop = false;
    const batch: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const add = batch.splice(0);
      setLines((l) => [...l, ...add].slice(-KEEP));
    };
    // A real timer: a test context's instant sleep would spin.
    void runLogs(
      { ...svc.ctx, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
      { follow: true, tail: 200, pollMs: 500, shouldStop: () => stop },
      (l) => {
        batch.push(l);
        timer ??= setTimeout(flush, 50);
      },
    );
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [svc]);
  const [frozen, setFrozen] = useState<string[]>([]);
  const pause = () => {
    setFrozen(lines);
    setPaused((x) => !x);
  };
  const clear = () => setLines([]);
  const actions: Action[] = [
    { label: paused ? "Follow" : "Pause", run: pause },
    { label: "Clear", run: clear },
  ];
  useKeys((input) => {
    if (input === "p") pause();
    if (input === "c") clear();
  });
  // Title 2, path 1, actions 2, margin 1.
  const height = Math.max(2, size.rows - 6);
  const shown = (paused ? frozen : lines).slice(-height);
  return (
    <Box flexDirection="column">
      <Title>Logs</Title>
      <Text dimColor wrap="truncate-start">{`${join(svc.ctx.paths.logs, "daemon.log")}${paused ? "  paused" : "  following"}`}</Text>
      <ActionList actions={actions} />
      <Box flexDirection="column" marginTop={1}>
        {shown.length === 0 ? <Dim>No log lines yet.</Dim> : null}
        {shown.map((l, i) => (
          <Text key={i} wrap="truncate">
            {l === "" ? " " : l}
          </Text>
        ))}
      </Box>
      <Legend keys={[["p", paused ? "follow" : "pause"], ["c", "clear"]]} />
    </Box>
  );
}
