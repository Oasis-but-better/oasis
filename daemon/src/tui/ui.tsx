// Small shared widgets: a text field (optionally hidden), a scrolling pick list with `/` filter, hint lines.
// Keys: Up/Down move, Right/Enter open, Left/Esc back, `/` filter, `q` quit (never while a text field has focus).

import { Box, Text, useInput } from "ink";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** Counts text fields that have focus, so the global `q` does not quit while the user types. */
export const TypingContext = createContext<{ current: number }>({ current: 0 });

export const Title = ({ children }: { children: ReactNode }) => (
  <Box marginBottom={1}>
    <Text bold>{children}</Text>
  </Box>
);

export const Hint = ({ children }: { children: ReactNode }) => (
  <Box marginTop={1}>
    <Text dimColor>{children}</Text>
  </Box>
);

export const Note = ({ ok, children }: { ok?: boolean; children: ReactNode }) => (
  <Text color={ok === undefined ? undefined : ok ? "green" : "red"}>{children}</Text>
);

export interface TextFieldProps {
  label: string;
  /** Show a bullet per character: the value is never drawn. */
  hidden?: boolean;
  initial?: string;
  placeholder?: string;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
  onAt?: (value: string) => void;
}

export function TextField({ label, hidden, initial = "", placeholder, onSubmit, onCancel, onAt }: TextFieldProps) {
  const [value, setValue] = useState(initial);
  const typing = useContext(TypingContext);
  useEffect(() => {
    typing.current++;
    return () => void typing.current--;
  }, [typing]);
  useInput((input, key) => {
    if (key.return) return onSubmit(value);
    if (key.escape) return onCancel?.();
    if (key.backspace || key.delete) return setValue((v) => v.slice(0, -1));
    if (key.ctrl && input === "u") return setValue("");
    if (key.ctrl || key.meta || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.tab) return;
    // `@` at the start of a word opens the picker; inside a word (an email address) it is plain text.
    if (input === "@" && onAt && (value === "" || /\s$/.test(value))) return onAt(value);
    if (input) setValue((v) => v + input.replace(/[\r\n]/g, ""));
  });
  const shown = hidden ? "•".repeat(value.length) : value;
  return (
    <Box>
      <Text>{label} </Text>
      <Text>{shown}</Text>
      <Text inverse> </Text>
      {value === "" && placeholder ? <Text dimColor> {placeholder}</Text> : null}
    </Box>
  );
}

export interface PickProps<T> {
  items: readonly T[];
  /** One row of text, or a node. */
  render: (item: T, selected: boolean) => ReactNode;
  /** Text the `/` filter matches. Omit to turn the filter off. */
  match?: (item: T) => string;
  onSelect: (item: T) => void;
  onCancel?: () => void;
  /** Extra keys: return true when handled. */
  onKey?: (input: string, item: T | undefined) => boolean | void;
  /** Rows shown at once. */
  height?: number;
  empty?: string;
  /** Start on this index of `items`. */
  start?: number;
}

export function Pick<T>({ items, render, match, onSelect, onCancel, onKey, height = 12, empty = "(none)", start = 0 }: PickProps<T>) {
  const [query, setQuery] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [index, setIndex] = useState(start);
  const typing = useContext(TypingContext);
  const filterOn = useRef(false);
  useEffect(() => {
    if (filtering) {
      typing.current++;
      filterOn.current = true;
      return () => {
        typing.current--;
        filterOn.current = false;
      };
    }
    return undefined;
  }, [filtering, typing]);

  const q = query.trim().toLowerCase();
  const shown = match && q !== "" ? items.filter((i) => match(i).toLowerCase().includes(q)) : items;
  const at = Math.min(index, Math.max(0, shown.length - 1));

  useInput((input, key) => {
    if (filtering) {
      if (key.return) return setFiltering(false);
      if (key.escape) {
        setQuery("");
        return setFiltering(false);
      }
      if (key.backspace || key.delete) return setQuery((s) => s.slice(0, -1));
      if (key.upArrow || key.downArrow) return setIndex((i) => Math.max(0, Math.min(shown.length - 1, i + (key.downArrow ? 1 : -1))));
      if (input && !key.ctrl && !key.meta) {
        setIndex(0);
        setQuery((s) => s + input);
      }
      return;
    }
    if (key.upArrow) return setIndex(Math.max(0, at - 1));
    if (key.downArrow) return setIndex(Math.min(shown.length - 1, at + 1));
    if (key.return || key.rightArrow) return void (shown[at] !== undefined && onSelect(shown[at]!));
    if (key.escape || key.leftArrow) {
      if (q !== "") return setQuery("");
      return onCancel?.();
    }
    if (input === "/" && match) return setFiltering(true);
    if (onKey?.(input, shown[at])) return;
  });

  const top = Math.max(0, Math.min(at - Math.floor(height / 2), shown.length - height));
  const window = shown.slice(top, top + height);
  return (
    <Box flexDirection="column">
      {match && (filtering || q !== "") ? (
        <Text>
          <Text dimColor>filter: </Text>
          {query}
          {filtering ? <Text inverse> </Text> : null}
          <Text dimColor>  ({shown.length}/{items.length})</Text>
        </Text>
      ) : null}
      {shown.length === 0 ? <Text dimColor>{empty}</Text> : null}
      {window.map((item, i) => {
        const selected = top + i === at;
        return (
          <Box key={top + i}>
            <Text color={selected ? "cyan" : undefined}>{selected ? "> " : "  "}</Text>
            {render(item, selected)}
          </Box>
        );
      })}
      {top + height < shown.length ? <Text dimColor>  … {shown.length - top - height} more</Text> : null}
    </Box>
  );
}
