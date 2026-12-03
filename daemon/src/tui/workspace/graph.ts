// Pure helpers for the Git and Files tabs: an ASCII commit graph, relative times, branch labels, sizes.

import type { GraphCommit } from "../../contract/index.ts";

/** One graph prefix per commit, e.g. `*`, `| *`. Lanes follow first parents; extra parents open a lane. */
export function asciiGraph(commits: readonly GraphCommit[]): string[] {
  const lanes: (string | null)[] = [];
  return commits.map((c) => {
    let col = lanes.indexOf(c.sha);
    if (col < 0) {
      col = lanes.indexOf(null);
      if (col < 0) col = lanes.length;
      lanes[col] = c.sha;
    }
    const cells = lanes.map((l, i) => (i === col ? "*" : l === null ? " " : "|"));
    // Other lanes waiting for this commit end here (a branch joins back in).
    lanes.forEach((l, i) => { if (i !== col && l === c.sha) lanes[i] = null; });
    const [first, ...rest] = c.parents;
    lanes[col] = first ?? null;
    for (const p of rest) {
      if (lanes.includes(p)) continue;
      const free = lanes.indexOf(null);
      if (free >= 0) lanes[free] = p;
      else lanes.push(p);
    }
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();
    return cells.join(" ").trimEnd();
  });
}

export function relTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  if (d < 365) return `${Math.floor(d / 30)}mo`;
  return `${Math.floor(d / 365)}y`;
}

/** Branch labels for a commit: `(HEAD -> main, origin/main)`, or "". */
export function refLabel(refs: readonly string[]): string {
  const r = refs.filter((x) => x !== "");
  return r.length ? `(${r.join(", ")})` : "";
}

export function fmtSize(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
