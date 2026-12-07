// Logs: follow the daemon log (`oasis logs --follow`), newest lines at the bottom.

import { Box, Text, useStdout } from "ink";
import { join } from "node:path";
import { useEffect, useState } from "react";
import { runLogs } from "../../cli/logs.ts";
import { useServices } from "../services.ts";
import { Dim, Legend, Title, useKeys } from "../ui.tsx";

const KEEP = 1000;

export function Logs() {
  const svc = useServices();
  const { stdout } = useStdout();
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
  useKeys((input) => {
    if (input === "p") {
      setFrozen(lines);
      setPaused((x) => !x);
    }
    if (input === "c") setLines([]);
  });
  const height = Math.max(5, ((stdout as NodeJS.WriteStream).rows || 30) - 14);
  const shown = (paused ? frozen : lines).slice(-height);
  return (
    <Box flexDirection="column">
      <Title>Logs</Title>
      <Dim>{`${join(svc.ctx.paths.logs, "daemon.log")}${paused ? "  paused" : "  following"}`}</Dim>
      <Box flexDirection="column" marginTop={1}>
        {shown.length === 0 ? <Dim>No log lines yet.</Dim> : null}
        {shown.map((l, i) => (
          <Text key={i} wrap="wrap">
            {l === "" ? " " : l}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Legend keys={[["p", paused ? "follow" : "pause"], ["c", "clear"]]} />
      </Box>
    </Box>
  );
}
