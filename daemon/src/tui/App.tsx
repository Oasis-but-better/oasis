// The TUI shell: a header, a left nav of nine screens, the screen, the output pane of the last job, and the key legend.
// The shell fits the terminal: the header, the nav and the legend always show; the screen scrolls inside the rows left
// (PgUp/PgDn), and it follows a resize.
// Two focus zones: the menu (Up/Down pick a screen, Enter or Right go in) and the screen (its own keys; Esc or Left go back).
// Global keys: 1-9 or Tab / Shift+Tab switch screens, q or Ctrl+C quits (asking first while a job runs).

import { Box, Text, measureElement, useInput, useStdout, type DOMElement } from "ink";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { daemonRunning } from "../cli/daemonctl.ts";
import { Agents } from "./screens/Agents.tsx";
import { Factory } from "./screens/Factory.tsx";
import { Logs } from "./screens/Logs.tsx";
import { Overview } from "./screens/Overview.tsx";
import { Pairing } from "./screens/Pairing.tsx";
import { Power } from "./screens/Power.tsx";
import { Setup } from "./screens/Setup.tsx";
import { Skills } from "./screens/Skills.tsx";
import { Update } from "./screens/Update.tsx";
import { Workspaces } from "./screens/Workspaces.tsx";
import { ServicesContext, useJob, useServices, useSticky, type Services } from "./services.ts";
import { ACCENT, FocusContext, KeyLegend, legendWidth, ModalContext, Output, ShellContext, useFree, type Keys, type Shell as ShellState } from "./ui.tsx";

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
  { id: "factory", name: "Factory", View: Factory },
] as const;

export type ScreenId = (typeof SCREENS)[number]["id"];

const GLOBAL_KEYS: Keys = [["1-9,0", "screen"], ["Tab", "next"], ["q", "quit"]];
const MENU_KEYS: Keys = [["↑↓", "move"], ["Enter", "open"]];
const NAV_WIDTH = 16;
const NARROW_COLS = 72;

const navKey = (i: number) => (i === 9 ? "0" : String(i + 1));

export interface Size {
  rows: number;
  cols: number;
}

export type Focus = "menu" | "screen";

export function App({ services, initial = "overview", onScreen, size, focus }: { services: Services; initial?: ScreenId; onScreen?: (s: ScreenId) => void; size?: Size; focus?: Focus }) {
  const [depth, setDepth] = useState(0);
  const open = useCallback(() => {
    setDepth((d) => d + 1);
    return () => setDepth((d) => d - 1);
  }, []);
  const modal = useMemo(() => ({ depth, open }), [depth, open]);
  return (
    <ServicesContext.Provider value={services}>
      <ModalContext.Provider value={modal}>
        <Shell initial={initial} {...(onScreen ? { onScreen } : {})} {...(size ? { size } : {})} {...(focus ? { focus } : {})} />
      </ModalContext.Provider>
    </ServicesContext.Provider>
  );
}

/** The terminal's size, following resizes. A stream with no size (tests, a pipe) counts as 40 by 100. */
function useTerminalSize(fixed?: Size): Size {
  const { stdout } = useStdout();
  const read = (): Size => fixed ?? { rows: (stdout as NodeJS.WriteStream).rows || 40, cols: (stdout as NodeJS.WriteStream).columns || 100 };
  const [size, setSize] = useState(read);
  useEffect(() => {
    if (fixed) return setSize(fixed);
    const on = () => setSize(read());
    stdout.on("resize", on);
    return () => void stdout.off("resize", on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stdout, fixed?.rows, fixed?.cols]);
  return size;
}

function Shell({ initial, onScreen, size: fixed, focus: start = "menu" }: { initial: ScreenId; onScreen?: (s: ScreenId) => void; size?: Size; focus?: Focus }) {
  const svc = useServices();
  const job = useJob();
  const size = useTerminalSize(fixed);
  const [index, setIndexRaw] = useState(Math.max(0, SCREENS.findIndex((s) => s.id === initial)));
  // Kept per Services: the TUI remounts after a suspended program and comes back where it was.
  const [focus, setFocus] = useSticky<Focus>("shell.focus", () => start);
  const content = useRef<DOMElement>(null);
  const [keys, setKeys] = useState<Keys>([]);
  const [offset, setOffset] = useState(0);
  const [maxOffset, setMaxOffset] = useState(0);
  const [quitting, setQuitting] = useState(false);
  const screen = SCREENS[index]!;
  svc.screen.current = screen.name;

  const setIndex = (i: number) => {
    const n = (i + SCREENS.length) % SCREENS.length;
    if (n === index) return;
    // A finished job belongs to its screen; a running one keeps showing, labelled with where it came from.
    svc.jobs.clear();
    setOffset(0);
    setIndexRaw(n);
    onScreen?.(SCREENS[n]!.id);
  };
  const quit = () => (job.status === "running" ? setQuitting(true) : svc.exit());

  const free = useFree() && job.prompt === undefined && !quitting;
  useInput(
    (input, key) => {
      if (input === "q") return quit();
      const n = Number(input);
      // 1-9 or 0 picks a screen (0 -> 10th screen Factory) and goes into it.
      if (input === "0" && SCREENS.length >= 10) return (setIndex(9), setFocus("screen"));
      if (Number.isInteger(n) && n >= 1 && n <= Math.min(9, SCREENS.length)) return (setIndex(n - 1), setFocus("screen"));
      if (key.tab) return (setIndex(index + (key.shift ? -1 : 1)), setFocus("screen"));
      const page = Math.max(1, Math.floor(body / 2));
      if (key.pageDown) return setOffset((o) => Math.min(maxOffset, o + page));
      if (key.pageUp) return setOffset((o) => Math.max(0, o - page));
      if (focus === "menu") {
        if (key.downArrow) return setIndex(index + 1);
        if (key.upArrow) return setIndex(index - 1);
        if (key.return || key.rightArrow) return setFocus("screen");
      } else if (key.escape || key.leftArrow) return setFocus("menu");
    },
    { isActive: free },
  );
  // Ctrl+C always reaches the shell, even while a field or a question has the keyboard.
  useInput((input, key) => {
    // A second Ctrl+C on the quit question means yes.
    if (key.ctrl && input === "c") (quitting ? svc.exit() : quit());
  });

  const narrow = size.cols < NARROW_COLS;
  const zoneKeys: Keys = focus === "menu" ? MENU_KEYS : [...keys, ...(free ? ([["Esc", "back"]] as const) : [])];
  const allKeys: Keys = [...zoneKeys, ...(maxOffset > 0 ? ([["PgUp/PgDn", "scroll"]] as const) : []), ...GLOBAL_KEYS];
  const legendRows = Math.max(1, Math.ceil((legendWidth(allKeys) + 4) / Math.max(20, size.cols)));
  // header 1 (+1 compact nav row when narrow), margin 1, legend margin 1, legend.
  const navRows = narrow ? 3 : 0;
  const body = Math.max(4, size.rows - 3 - navRows - legendRows);
  const outputRows = job.status === "idle" ? 0 : Math.min(10, Math.max(5, Math.floor(body * 0.4)));
  const screenRows = Math.max(2, body - outputRows);
  const reveal = useCallback((y: number) => setOffset((o) => (y < o ? y : y + 1 > o + screenRows ? y + 1 - screenRows : o)), [screenRows]);
  const scroll = useCallback((by: number) => setOffset((o) => Math.max(0, Math.min(maxOffset, o + by))), [maxOffset]);
  const contentCols = narrow ? Math.max(20, size.cols) : Math.max(20, size.cols - NAV_WIDTH - 3);
  const shell = useMemo<ShellState>(
    () => ({ setKeys, rows: screenRows, cols: contentCols, screen: screen.id, content, reveal, scroll }),
    [screenRows, contentCols, screen.id, reveal, scroll],
  );
  const running = daemonRunning(svc.ctx);

  return (
    <ShellContext.Provider value={shell}>
      <Box flexDirection="column" width={size.cols} height={size.rows} overflow="hidden">
        <Box height={1} flexShrink={0}>
          <Text wrap="truncate">
            <Text bold color={ACCENT}>oasis</Text>
            <Text dimColor>  {svc.ctx.version}  </Text>
            <Text {...(running ? { color: "green" } : { dimColor: true })}>{running ? "● daemon running" : "○ daemon stopped"}</Text>
            {job.status === "running" ? <Text color={ACCENT}>  running: {job.title}</Text> : null}
          </Text>
        </Box>
        {narrow ? (
          <Box height={2} marginTop={1} flexShrink={0}>
            <Text wrap="wrap">
              {SCREENS.map((s, i) => (
                <Text key={s.id} {...(i === index ? { bold: true, color: ACCENT } : { dimColor: true })}>
                  {i > 0 ? " " : ""}{navKey(i)}:{s.name}
                </Text>
              ))}
            </Text>
          </Box>
        ) : null}
        <Box marginTop={1} height={body} flexShrink={0}>
          {narrow ? null : (
            <Box flexDirection="column" width={NAV_WIDTH + 1} flexShrink={0} marginRight={2} borderStyle="single" borderTop={false} borderBottom={false} borderLeft={false} borderColor="gray" paddingRight={1}>
              {SCREENS.map((s, i) => (
                <Text key={s.id} wrap="truncate" {...(i === index ? { bold: true, ...(focus === "menu" ? { color: ACCENT } : {}) } : {})}>
                  {i === index ? "> " : "  "}
                  <Text dimColor={i !== index}>{navKey(i)}</Text> {s.name}
                </Text>
              ))}
            </Box>
          )}
          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
            {quitting ? (
              <QuitConfirm title={job.title} onAnswer={(yes) => (yes ? svc.exit() : setQuitting(false))} />
            ) : (
              <>
                <FocusContext.Provider value={focus === "screen"}>
                  <Scroll height={screenRows} offset={offset} onMax={setMaxOffset} inner={content}>
                    <screen.View key={screen.id} />
                  </Scroll>
                </FocusContext.Provider>
                {outputRows > 0 ? <Output height={outputRows} screen={screen.name} /> : null}
              </>
            )}
          </Box>
        </Box>
        <Box marginTop={1} flexDirection="column" flexShrink={0}>
          {job.refused ? (
            <Text color="yellow" wrap="truncate">
              {job.refused}
            </Text>
          ) : null}
          <KeyLegend keys={allKeys} />
        </Box>
      </Box>
    </ShellContext.Provider>
  );
}

/** The screen in a window of `height` rows, moved up by `offset`. Reports how far it can scroll. */
function Scroll({ height, offset, onMax, inner: ref, children }: { height: number; offset: number; onMax: (n: number) => void; inner: RefObject<DOMElement | null>; children: ReactNode }) {
  const max = useRef(0);
  const measure = () => {
    if (!ref.current) return;
    const m = Math.max(0, measureElement(ref.current).height - height);
    if (m !== max.current) (max.current = m), onMax(m);
  };
  useLayoutEffect(measure);
  // The screen re-renders on its own (data arriving) without this component: measure again now and then.
  useEffect(() => {
    const t = setInterval(measure, 250);
    return () => clearInterval(t);
  });
  return (
    <Box height={height} overflow="hidden" flexDirection="column" flexShrink={0}>
      <Box ref={ref} flexDirection="column" flexShrink={0} marginTop={-Math.min(offset, max.current)}>
        {children}
      </Box>
    </Box>
  );
}

function QuitConfirm({ title, onAnswer }: { title: string; onAnswer: (yes: boolean) => void }) {
  useInput((input, key) => {
    if (input === "y" || input === "Y") onAnswer(true);
    else if (input === "n" || input === "N" || key.escape || key.return) onAnswer(false);
  });
  return (
    <Box flexDirection="column">
      <Text bold>Quit oasis</Text>
      <Text>{`"${title}" is still running. Quitting stops it and the programs it started.`}</Text>
      <Text>
        <Text color="red">Quit and stop it? </Text>
        <Text bold>[y/N]</Text>
      </Text>
    </Box>
  );
}
