// Demo data for the dev daemon: three workspaces from public repos and an inbox with both agents (Claude Code and
// Antigravity), one hand-over, Markdown replies with images. Dev home only; never the live ~/.oasis.
//   scripts/dev-daemon.sh init && scripts/dev-daemon.sh run --fake    (daemon running, empty DB)
//   cd daemon && npx tsx ../scripts/demo-seed.mts <dev home> <demo-ws dir>
// <demo-ws dir> holds the folders commander/ slugify/ p-limit/ (each a clone, nested one level: commander/commander.js).
// Workspaces are registered through the daemon (workspace.create); inbox rows are written straight to its SQLite file.
// Run the app after seeding: the snapshot reads the rows. Run it once per fresh `init`.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { WebSocket } from "../daemon/node_modules/ws/wrapper.mjs";
import { BlobStore } from "../daemon/src/inbox/blobs.ts";
import { InboxStore } from "../daemon/src/inbox/store.ts";
import { Store } from "../daemon/src/store/index.ts";
import type { InboxAgent } from "../daemon/src/contract/index.ts";

const [home, wsDir] = process.argv.slice(2);
if (!home || !wsDir || /[\\/]\.oasis\/?$/.test(home)) {
  console.error("usage: demo-seed.mts <dev home> <demo-ws dir>  (never ~/.oasis)");
  process.exit(2);
}
const dataDir = join(home, "data");
const assets = resolve(import.meta.dirname, "demo-assets");
const url = process.env.OASIS_DEV_URL ?? "ws://127.0.0.1:7879";
if (new URL(url).port === "7878") throw new Error("refusing the live daemon");

async function createWorkspaces(items: [string, string][]): Promise<void> {
  const token = readFileSync(join(home, "dev-token"), "utf8").trim();
  const ws = new WebSocket(url);
  await new Promise<void>((ok, fail) => {
    let n = 0;
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token, app_version: "demo-seed" })));
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      if (f.type === "snapshot") items.forEach(([name, dir], i) => ws.send(JSON.stringify({ type: "command", id: `w${i}`, cmd: "workspace.create", args: { name, source: { kind: "folder", path: join(wsDir, dir) } } })));
      if (f.type === "ack") {
        if (!f.ok) return fail(new Error(`${f.id}: ${f.error}`));
        if (++n === items.length) ok();
      }
    });
    ws.on("error", fail);
  });
  ws.close();
}

await createWorkspaces([["Commander", "commander"], ["Slugify", "slugify"], ["P-Limit", "p-limit"]]);

let at = Date.now();
const store = new Store({ dataDir, clock: { now: () => new Date(at) } });
const inbox = new InboxStore(store, { now: () => new Date(at) });
const blobs = new BlobStore(dataDir);
const ids = new Map(store.list<{ id: string; name: string }>("workspaces").map((w) => [w.name, w.id]));
const img = (file: string, name = file) => blobs.put(join(assets, file), name);

const MIN = 60_000;
function thread(ws: string, agent: InboxAgent, title: string, minutesAgo: number) {
  at = Date.now() - minutesAgo * MIN;
  return inbox.createThread({ workspace: ids.get(ws)!, agent, title });
}
function owner(t: string, text: string, plus = 0) { at += plus * MIN; inbox.addMessage({ thread: t, sender: "owner", kind: "ask", body: text }); }
function reply(t: string, agent: InboxAgent, body: string, files: string[], plusMin: number, workedMs: number) {
  at += plusMin * MIN;
  const infos = files.map((f) => img(f));
  inbox.addMessage({ thread: t, sender: "agent", agent, kind: "reply", body: infos.reduce((b, i) => b.replace(`](${i.name})`, `](oasis-blob:${i.sha256})`), body), workedMs, attachments: infos });
  inbox.setStatus(t, "replied");
}

// 1. Claude: README diagram (Commander)
let t = thread("Commander", "claude-code", "Add a quick-start diagram to the README", 190);
owner(t.id, "Add a quick-start diagram to the README that shows install, define and run.");
reply(t.id, "claude-code", [
  "Added a quick-start diagram above the install section.",
  "",
  "![Quick start](quick-start.png)",
  "",
  "- [x] Diagram added to `Readme.md`",
  "- [x] Checked the steps against `examples/`",
  "- [ ] Export an SVG copy for the docs site",
  "",
  "```js",
  "const { program } = require('commander');",
  "program.option('-d, --debug').parse();",
  "```",
].join("\n"), ["quick-start.png"], 4, 3 * MIN + 20_000);

// 2. Antigravity: flaky test (Commander)
t = thread("Commander", "antigravity", "Fix flaky login test", 130);
owner(t.id, "The login test fails about one run in three on CI. Find out why and fix it.");
reply(t.id, "antigravity", [
  "Fixed. The test read the session cookie before the redirect finished.",
  "",
  "| Check | Result |",
  "|---|---|",
  "| Unit tests | 214 pass |",
  "| Login test, 50 reruns | 0 failures |",
  "",
  "![Failures before and after](login-failures.png)",
  "",
  "```diff",
  "- await page.click('#login');",
  "+ await Promise.all([page.waitForURL('/home'), page.click('#login')]);",
  "```",
].join("\n"), ["login-failures.png"], 6, 5 * MIN + 10_000);

// 3. Claude: dark mode (Slugify)
t = thread("Slugify", "claude-code", "Add dark mode to settings", 75);
owner(t.id, "Add a dark mode option to the Appearance settings, with the butter accent.");
reply(t.id, "claude-code", [
  "Dark mode is in. Light keeps the marine accent. Dark uses butter.",
  "",
  "![Light](settings-light.png)",
  "",
  "![Dark](settings-dark.png)",
  "",
  "- [x] Theme row in Appearance",
  "- [x] Accent follows the theme",
  "- [x] Persisted across launches",
].join("\n"), ["settings-light.png", "settings-dark.png"], 3, 2 * MIN + 40_000);

// 4. Antigravity, handed over to Claude (Slugify)
t = thread("Slugify", "antigravity", "Speed up the test suite", 55);
owner(t.id, "The test suite takes too long. Find the slow parts.");
reply(t.id, "antigravity", [
  "The slowest 20 percent of tests build the same lookup table every time.",
  "",
  "- [x] Profiled the suite: 41 s total, 17 s in `transliterate`",
  "- [ ] Cache the table per process",
].join("\n"), [], 4, 90_000);
owner(t.id, "Good find. Review the plan before I merge anything.", 8);
inbox.setAgent(t.id, "claude-code");
at += 1000;
inbox.addMessage({ thread: t.id, sender: "system", kind: "note", body: "Handed over to Claude Code" });
reply(t.id, "claude-code", [
  "The plan holds. One change: build the table lazily, so import time stays flat.",
  "",
  "```js",
  "let table;",
  "const getTable = () => (table ??= buildTable());",
  "```",
  "",
  "Merge when the benchmark shows under 25 s.",
].join("\n"), [], 3, 75_000);

// 5. Antigravity (P-Limit)
t = thread("P-Limit", "antigravity", "Write migration notes for v7", 32);
owner(t.id, "Write short migration notes for the next major version.");
reply(t.id, "antigravity", [
  "Drafted `docs/migrating-to-7.md`.",
  "",
  "| Change | Action |",
  "|---|---|",
  "| `limit.clearQueue()` returns a count | Read the return value if you need it |",
  "| Node 20 minimum | Update your engines field |",
  "",
  "- [x] Notes written",
  "- [x] Linked from the README",
].join("\n"), [], 3, 120_000);

// 6. Claude (P-Limit)
t = thread("P-Limit", "claude-code", "Why does clearQueue drop pending jobs?", 12);
owner(t.id, "Why does clearQueue drop pending jobs instead of rejecting them?");
reply(t.id, "claude-code", [
  "It empties the internal queue and never settles those promises. Callers that await them hang.",
  "",
  "```js",
  "limit.clearQueue(); // pending promises stay pending",
  "```",
  "",
  "Safer: reject each queued job with an `AbortError`, then clear.",
  "",
  "- [x] Read `index.js` and the tests",
  "- [ ] Open a PR if you want the change",
].join("\n"), [], 2, 55_000);

// The two newest threads stay unread; the rest are read.
for (const r of store.db.prepare("SELECT id FROM threads ORDER BY created_at LIMIT 4").all() as { id: string }[]) inbox.markRead(r.id);
store.close();
console.log("seeded", ids.size, "workspaces and threads");
