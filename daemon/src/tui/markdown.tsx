// Terminal Markdown for agent replies: headings bold, lists, task boxes, aligned tables, dimmed code, quotes, rules.
// Images (`![alt](oasis-blob:<sha>)`) show as `[image: alt]`; the TUI does not open images.

import { Box, Text } from "ink";
import type { ReactNode } from "react";

/** Inline spans: **bold**, `code` (dim), [text](url) (text, then the url dim), ![alt](src) as [image: alt]. */
export function inline(src: string, keyBase = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(!?)\[([^\]]*)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
  let at = 0;
  let n = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m.index > at) out.push(src.slice(at, m.index));
    const k = `${keyBase}${n++}`;
    if (m[3] !== undefined) {
      out.push(m[1] ? <Text key={k} dimColor>[image: {m[2] || "image"}]</Text> : <Text key={k}>{m[2]} <Text dimColor underline>{m[3]}</Text></Text>);
    } else if (m[4] !== undefined) out.push(<Text key={k} bold>{m[4]}</Text>);
    else out.push(<Text key={k} dimColor>{m[5]}</Text>);
    at = m.index + m[0].length;
  }
  if (at < src.length) out.push(src.slice(at));
  return out;
}

/** The visible text of one inline run, for table column width. */
const plain = (s: string) =>
  s
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, a: string) => `[image: ${a || "image"}]`)
    .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, a: string, b: string) => `${a} ${b}`)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");

const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const isDivider = (line: string) => line.includes("-") && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

export function Markdown({ body }: { body: string }) {
  const lines = body.replace(/\r\n/g, "\n").trim().split("\n");
  const blocks: ReactNode[] = [];
  let blank = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const key = `b${i}`;
    if (line.trim() === "") {
      if (!blank && blocks.length > 0) blocks.push(<Text key={key}> </Text>);
      blank = true;
      continue;
    }
    blank = false;
    if (/^\s*```/.test(line)) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]!); i++) code.push(lines[i]!);
      blocks.push(<Box key={key} flexDirection="column">{code.map((c, j) => <Text key={j} dimColor>{"    "}{c}</Text>)}</Box>);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isDivider(lines[i + 1]!)) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== ""; i++) rows.push(cells(lines[i]!));
      i--;
      const width = head.map((h, c) => Math.max(plain(h).length, ...rows.map((r) => plain(r[c] ?? "").length)));
      const row = (r: string[], bold: boolean, rk: string) => (
        <Box key={rk}>
          {head.map((_h, c) => {
            const raw = r[c] ?? "";
            const pad = " ".repeat(Math.max(0, width[c]! - plain(raw).length));
            return (
              <Text key={c} bold={bold}>
                {bold ? raw : inline(raw, `${rk}c${c}`)}{pad}{c < head.length - 1 ? "  " : ""}
              </Text>
            );
          })}
        </Box>
      );
      blocks.push(
        <Box key={key} flexDirection="column">
          {row(head, true, `${key}h`)}
          <Text dimColor>{width.map((w) => "─".repeat(w)).join("  ")}</Text>
          {rows.map((r, j) => row(r, false, `${key}r${j}`))}
        </Box>,
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      blocks.push(<Text key={key} bold underline={h[1]!.length === 1}>{inline(h[2]!, key)}</Text>);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<Text key={key} dimColor>{"─".repeat(24)}</Text>);
      continue;
    }
    const q = /^>\s?(.*)$/.exec(line);
    if (q) {
      blocks.push(<Text key={key} dimColor>│ {inline(q[1]!, key)}</Text>);
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    if (li) {
      const indent = " ".repeat(Math.min(8, li[1]!.length));
      const task = li[3];
      const bullet = task !== undefined ? (task === " " ? "[ ]" : "[x]") : /\d/.test(li[2]!) ? li[2]! : "•";
      blocks.push(
        <Text key={key}>
          {indent}<Text color={task !== undefined && task !== " " ? "green" : undefined}>{bullet}</Text> {inline(li[4]!, key)}
        </Text>,
      );
      continue;
    }
    blocks.push(<Text key={key}>{inline(line, key)}</Text>);
  }
  return <Box flexDirection="column">{blocks}</Box>;
}
