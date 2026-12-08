// Shared widgets: status marks, the key legend, a text field, a pick list, and the output pane with its prompts.
// One accent (cyan) marks the selection and active state. Red is for failures and destructive questions only.

import { Box, Text, useInput, type DOMElement, type Key } from "ink";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useJob, useSticky } from "./services.ts";

export const ACCENT = "cyan";

/** Counts open text fields and prompts. While one is open, screen keys and the global keys stay quiet. */
export const ModalContext = createContext<{ depth: number; open: () => () => void }>({ depth: 0, open: () => () => undefined });

/** Keys for a screen are live only when no field or prompt has the keyboard. */
export const useFree = (): boolean => useContext(ModalContext).depth === 0;

/** True while the screen (not the left menu) has the keyboard. */
export const FocusContext = createContext(true);

/** Screen keys: live only when the screen has focus and no field or question has the keyboard. */
export function useKeys(handler: (input: string, key: Key) => void): void {
  const free = useFree();
  const focus = useContext(FocusContext);
  const job = useJob();
  useInput(handler, { isActive: free && focus && job.prompt === undefined });
}

export function useModal(): void {
  const { open } = useContext(ModalContext);
  useEffect(() => open(), [open]);
}

export const Title = ({ children }: { children: ReactNode }) => (
  <Box marginBottom={1}>
    <Text bold>{children}</Text>
  </Box>
);

export const Dim = ({ children }: { children: ReactNode }) => <Text dimColor>{children}</Text>;

export type Status = "ok" | "warn" | "fail" | "off" | "run";

const MARKS: Record<Status, { text: string; color?: string; dim?: boolean }> = {
  ok: { text: "ok  ", color: "green" },
  warn: { text: "warn", color: "yellow" },
  fail: { text: "fail", color: "red" },
  off: { text: "--  ", dim: true },
  run: { text: "..  ", color: ACCENT },
};

/** A fixed-width status word: ok, warn, fail, -- (not run), .. (running). */
export const Mark = ({ s }: { s: Status }) => {
  const m = MARKS[s];
  return (
    <Text {...(m.color ? { color: m.color } : {})} dimColor={m.dim === true}>
      {m.text}
    </Text>
  );
};

/** On or off, for host switches. */
export const Switch = ({ on }: { on: boolean | undefined }) => (on ? <Text color={ACCENT}>on </Text> : <Text dimColor>off</Text>);

export type Keys = readonly (readonly [string, string])[];

/** The shell's legend line and the rows a screen may use; screens publish their keys into it. */
export interface Shell {
  setKeys: (keys: Keys) => void;
  rows: number;
  cols: number;
  /** The current screen's id, to key state that survives a remount. */
  screen: string;
  /** The scrolled content box, to find a row's place in it. */
  content: RefObject<DOMElement | null>;
  /** Scroll so that content row `y` shows. */
  reveal: (y: number) => void;
  /** Scroll the screen by rows (a selection at its first or last row hands its arrow keys to this). */
  scroll: (by: number) => void;
}
export const ShellContext = createContext<Shell>({ setKeys: () => undefined, rows: 40, cols: 100, screen: "", content: { current: null }, reveal: () => undefined, scroll: () => undefined });

/** The rows and columns the current screen has (the shell keeps its header, nav and legend outside them). */
export const useScreenSize = (): { rows: number; cols: number } => {
  const { rows, cols } = useContext(ShellContext);
  return { rows, cols };
};

/** A screen's keys: shown in the legend at the bottom of the shell, which never scrolls away. */
export function Legend({ keys }: { keys: Keys }): null {
  const { setKeys } = useContext(ShellContext);
  const sig = JSON.stringify(keys);
  useEffect(() => (setKeys(keys), () => setKeys([])), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

/** Characters the legend takes, to know how many rows it wraps to. */
export const legendWidth = (keys: Keys): number => keys.reduce((n, [k, l], i) => n + (i > 0 ? 3 : 0) + k.length + 1 + l.length, 0);

/** The legend line itself (the shell draws it). */
export const KeyLegend = ({ keys }: { keys: Keys }) => (
  <Text wrap="wrap">
    {keys.map(([k, label], i) => (
      <Text key={`${k}-${i}`}>
        {i > 0 ? "   " : ""}
        <Text bold>{k}</Text>
        <Text dimColor> {label}</Text>
      </Text>
    ))}
  </Text>
);

export interface TextFieldProps {
  label: string;
  initial?: string;
  placeholder?: string;
  /** Show `•` for each character: a value that must not be read off the screen. */
  mask?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export function TextField({ label, initial = "", placeholder, mask = false, onSubmit, onCancel }: TextFieldProps) {
  const [value, setValue] = useState(initial);
  useModal();
  useInput((input, key) => {
    if (key.return) return onSubmit(value);
    if (key.escape) return onCancel();
    if (key.backspace || key.delete) return setValue((v) => v.slice(0, -1));
    if (key.ctrl && input === "u") return setValue("");
    if (key.ctrl || key.meta || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.tab) return;
    if (input) setValue((v) => v + input.replace(/[\r\n]/g, ""));
  });
  return (
    <Box flexDirection="column">
      <Box>
        <Text>{label} </Text>
        <Text>{mask ? "•".repeat(value.length) : value}</Text>
        <Text inverse> </Text>
        {value === "" && placeholder ? <Text dimColor> {placeholder}</Text> : null}
      </Box>
      <Dim>Enter save   Esc cancel</Dim>
    </Box>
  );
}

/** Up and down move the selection; the caller owns the index and acts on its own keys. */
export function useSelection(count: number): [number, (i: number) => void] {
  const { screen, scroll } = useContext(ShellContext);
  // Kept per screen, so it survives the remount after a suspended program.
  const [index, setIndex] = useSticky(`selection.${screen}`, () => 0);
  const at = Math.min(index, Math.max(0, count - 1));
  useKeys((_input, key) => {
    if (key.upArrow) at <= 0 ? scroll(-1) : setIndex(at - 1);
    if (key.downArrow) at >= count - 1 ? scroll(1) : setIndex(at + 1);
  });
  return [at, setIndex];
}

/** Rows with a selection marker. With `height`, only a window around the selection shows. */
export function Rows<T>({ items, at, render, empty, height }: { items: readonly T[]; at: number; render: (item: T, selected: boolean) => ReactNode; empty: string; height?: number }) {
  const focus = useContext(FocusContext);
  const { content, reveal } = useContext(ShellContext);
  const selected = useRef<DOMElement>(null);
  // Keep the selected row in view as it moves.
  useLayoutEffect(() => {
    let n: DOMElement | undefined = selected.current ?? undefined;
    if (!focus || !n || !content.current) return;
    let y = 0;
    while (n && n !== content.current) (y += n.yogaNode?.getComputedTop() ?? 0), (n = n.parentNode);
    if (n) reveal(y);
  }, [at, focus, items.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (items.length === 0) return <Dim>{empty}</Dim>;
  const h = Math.max(1, height ?? items.length);
  const fits = items.length <= h;
  const room = fits ? h : Math.max(1, h - 1);
  const top = fits ? 0 : Math.max(0, Math.min(at - Math.floor(room / 2), items.length - room));
  const shown = items.slice(top, top + room);
  return (
    <Box flexDirection="column">
      {shown.map((item, i) => (
        <Box key={top + i} {...(top + i === at ? { ref: selected } : {})}>
          <Text color={ACCENT} dimColor={!focus}>{top + i === at ? "> " : "  "}</Text>
          {render(item, top + i === at)}
        </Box>
      ))}
      {fits ? null : <Dim>{`  ${top + 1}-${top + shown.length} of ${items.length}`}</Dim>}
    </Box>
  );
}

export interface Action {
  label: string;
  run: () => void;
}

/** A screen's actions as a list: Up/Down select, Enter runs (the same code as the action's letter key). */
export function ActionList({ actions }: { actions: readonly Action[] }) {
  const [at] = useSelection(actions.length);
  useKeys((_input, key) => {
    if (key.return) actions[at]?.run();
  });
  return <Rows items={actions} at={at} render={(a, sel) => <Text bold={sel}>{a.label}</Text>} empty="" />;
}

/** A pick list that owns the keyboard until Enter or Esc. */
export function Choose<T>({ title, items, label, onPick, onCancel }: { title: string; items: readonly T[]; label: (t: T) => string; onPick: (t: T) => void; onCancel: () => void }) {
  const [at, setAt] = useState(0);
  useModal();
  useInput((_input, key) => {
    if (key.upArrow) setAt((i) => Math.max(0, i - 1));
    if (key.downArrow) setAt((i) => Math.min(items.length - 1, i + 1));
    if (key.return && items[at] !== undefined) onPick(items[at]!);
    if (key.escape) onCancel();
  });
  return (
    <Box flexDirection="column">
      <Text bold>{title}</Text>
      <Rows items={items} at={at} render={(t, sel) => <Text bold={sel}>{label(t)}</Text>} empty="(none)" />
      <Dim>Up/Down choose   Enter pick   Esc cancel</Dim>
    </Box>
  );
}

/**
 * A pick list with type-to-filter. Typing narrows the rows, Up/Down move, Space marks (when `multi`), Enter picks the marked rows
 * or else the one under the cursor. `extra` rows end the list whatever the filter says. Owns the keyboard until Enter or Esc.
 */
export function FilterList<T>({ title, items, label, keyOf, onPick, onCancel, multi = false, extra = [], note, height = 8 }: {
  title: string;
  items: readonly T[];
  label: (t: T) => string;
  keyOf: (t: T) => string;
  onPick: (t: T[]) => void;
  onCancel: () => void;
  multi?: boolean;
  extra?: readonly Action[];
  /** A line under the filter: loading, or why there is nothing to pick. */
  note?: string;
  height?: number;
}) {
  const [filter, setFilter] = useState("");
  const [at, setAt] = useState(0);
  const [marked, setMarked] = useState<readonly string[]>([]);
  useModal();
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = items.filter((t) => words.every((w) => label(t).toLowerCase().includes(w)));
  const rows: readonly (T | Action)[] = [...shown, ...extra];
  const cur = Math.min(at, rows.length - 1);
  const isExtra = (r: T | Action | undefined): r is Action => r !== undefined && extra.includes(r as Action);
  useInput((input, key) => {
    if (key.escape) return onCancel();
    if (key.upArrow) return setAt(Math.max(0, cur - 1));
    if (key.downArrow) return setAt(Math.min(rows.length - 1, cur + 1));
    if (key.return) {
      const r = rows[cur];
      if (isExtra(r)) return r.run();
      const chosen = items.filter((t) => marked.includes(keyOf(t)));
      if (chosen.length > 0) return onPick(chosen);
      return r === undefined ? undefined : onPick([r]);
    }
    if (key.backspace || key.delete) return (setFilter((f) => f.slice(0, -1)), setAt(0));
    if (key.ctrl && input === "u") return (setFilter(""), setAt(0));
    if (key.ctrl || key.meta || key.leftArrow || key.rightArrow || key.tab) return;
    if (multi && input === " ") {
      const r = rows[cur];
      if (r === undefined || isExtra(r)) return;
      const k = keyOf(r);
      return setMarked((m) => (m.includes(k) ? m.filter((x) => x !== k) : [...m, k]));
    }
    if (input) (setFilter((f) => f + input.replace(/[\r\n]/g, "")), setAt(0));
  });
  return (
    <Box flexDirection="column">
      <Text bold>{title}</Text>
      <Box>
        <Text>Filter: </Text>
        <Text>{filter}</Text>
        <Text inverse> </Text>
        {note ? <Text dimColor>  {note}</Text> : null}
      </Box>
      <Rows
        items={rows}
        at={cur}
        height={height}
        empty=""
        render={(r, sel) =>
          isExtra(r) ? (
            <Text bold={sel} color={ACCENT}>{r.label}</Text>
          ) : (
            <Text bold={sel} wrap="truncate">{multi ? (marked.includes(keyOf(r)) ? "[x] " : "[ ] ") : ""}{label(r)}</Text>
          )
        }
      />
      <Dim>{`Type to filter  Up/Down  ${multi ? "Space mark  " : ""}Enter pick  Esc cancel`}</Dim>
    </Box>
  );
}

function ConfirmPrompt({ question, defaultYes, answer }: { question: string; defaultYes: boolean; answer: (yes: boolean) => void }) {
  useModal();
  useInput((input, key) => {
    if (input === "y" || input === "Y") return answer(true);
    if (input === "n" || input === "N" || key.escape) return answer(false);
    if (key.return) return answer(defaultYes);
  });
  return (
    <Text>
      <Text color={ACCENT}>? </Text>
      {question} <Text bold>{defaultYes ? "[Y/n]" : "[y/N]"}</Text>
    </Text>
  );
}

function AskPrompt({ question, answer }: { question: string; answer: (text: string) => void }) {
  return <TextField label={`? ${question}`} onSubmit={answer} onCancel={() => answer("")} />;
}

const STATUS_WORD = { idle: "", running: "running", ok: "done", failed: "failed" } as const;

/** The last job: title, state (and the screen it came from when that is another), its newest lines, and its question. `height` counts every row, border included. */
export function Output({ height, screen }: { height: number; screen: string }) {
  const job = useJob();
  if (job.status === "idle") return null;
  const room = Math.max(1, height - 3 - (job.prompt ? 2 : 0));
  const shown = job.lines.slice(-room);
  const from = job.source && job.source !== screen ? `  from ${job.source}` : "";
  return (
    <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} height={height} overflow="hidden" flexShrink={0}>
      <Text wrap="truncate">
        <Text bold>{job.title}</Text>
        <Text {...(job.status === "failed" ? { color: "red" } : job.status === "running" ? { color: ACCENT } : { dimColor: true })}>  {STATUS_WORD[job.status]}</Text>
        <Text dimColor>{from}</Text>
      </Text>
      {shown.map((l, i) => (
        <Text key={i} wrap="truncate">
          {l === "" ? " " : l}
        </Text>
      ))}
      {job.prompt?.kind === "confirm" ? <ConfirmPrompt key={job.prompt.question} {...job.prompt} /> : null}
      {job.prompt?.kind === "ask" ? <AskPrompt key={job.prompt.question} {...job.prompt} /> : null}
    </Box>
  );
}
