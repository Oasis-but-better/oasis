// A fake agent for tests and for the dev daemon (`OASIS_FAKE_AGENTS=1`). It is a node script the runner starts like any
// agent. It speaks Claude's stream-json on stdout and calls the real `oasis mcp-mail` server, so the whole path runs.
// The scenario comes from a tag in the prompt: [fake:question] [fake:reply-images] [fake:silent-exit] [fake:exit2]
// [fake:fail] [fake:slow] [fake:linger] [fake:denial] [fake:search]. No tag: a reply with Markdown, one image and a PR link.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { InboxAgent } from "../contract/index.ts";
import { claudeAdapter, claudeMcpConfig } from "./claude.ts";
import type { Adapter } from "./adapter.ts";

// Two tiny PNGs (16x12 blue, 12x16 yellow), also in fixtures/.
const PNG_A = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAFUlEQVR4nGOQqzhBEmIY1TCqATsCAAtvBpBlVMKtAAAAAElFTkSuQmCC";
const PNG_B = "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAQCAIAAACtAwlQAAAAFUlEQVR4nGP4sEWDIGIYVTSqiDhFAJexWRA2qs1YAAAAAElFTkSuQmCC";

const SELF = fileURLToPath(import.meta.url);

/** The fake takes the place of either agent. Its output is Claude's, so Claude's parser reads it. */
export function fakeAdapter(name: InboxAgent): Adapter {
  return {
    name,
    label: name === "claude-code" ? "Claude" : "Antigravity",
    argv: (t) => ({
      file: process.execPath,
      args: [SELF, "--mcp-config", t.mcpConfigPath, ...(t.session ? ["--resume", t.session] : []), "--", t.prompt],
      env: {},
      stdin: "ignore",
    }),
    parse: claudeAdapter.parse,
    resumeCommand: (session) => `fake --resume ${session}`,
  };
}

const say = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(argv: string[]): Promise<number> {
  const cfgPath = argv[argv.indexOf("--mcp-config") + 1]!;
  const resume = argv.includes("--resume") ? argv[argv.indexOf("--resume") + 1] : undefined;
  const prompt = argv.slice(argv.indexOf("--") + 1).join(" ");
  const tag = [...prompt.matchAll(/\[fake:([a-z0-9-]+)\]/g)].pop()?.[1];

  if (resume?.startsWith("gone")) {
    say({ type: "result", subtype: "error_during_execution", is_error: true, result: `No conversation found with session ID: ${resume}`, session_id: resume });
    return 1;
  }
  const session = resume ?? `fake-${randomUUID()}`;
  say({ type: "system", subtype: "init", session_id: session });

  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as ReturnType<typeof claudeMcpConfig>;
  const srv = cfg.mcpServers.oasis;
  const client = new Client({ name: "fake-agent", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: srv.command, args: srv.args, env: { ...(process.env as Record<string, string>), ...srv.env } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content?: { text?: string }[] };
    if (r.isError) throw new Error(r.content?.[0]?.text ?? "tool error");
    return r.content?.[0]?.text ?? "";
  };
  const out = srv.env.OASIS_OUT_DIR ?? ".";
  const done = async (code: number, result: string, extra: Record<string, unknown> = {}) => {
    say({ type: "result", subtype: code === 0 ? "success" : "error_during_execution", is_error: code !== 0 && result === "", result, permission_denials: [], session_id: session, ...extra });
    await client.close().catch(() => undefined);
    return code;
  };

  switch (tag) {
    case "question":
      await call("ask", { markdown: "Which environment should I use: **staging** or **production**?" });
      return done(0, "asked");
    case "silent-exit":
      return done(0, "Finished without calling a tool: all checks pass.");
    case "exit2":
      return done(2, "Which branch should I work on?");
    case "fail":
      return done(1, "");
    case "slow":
      await sleep(60_000);
      return done(0, "late");
    case "linger": {
      await call("reply", { markdown: "Done. Still thinking about it." });
      await sleep(60_000);
      return done(0, "late");
    }
    case "search": {
      const hits = await call("search_mail", { query: prompt.replace(/\[fake:[^\]]*\]/g, "").trim().split(/\s+/)[0] ?? "x" });
      await call("reply", { markdown: `Search gave:\n\n\`\`\`json\n${hits}\n\`\`\`` });
      return done(0, "replied");
    }
    case "denial": {
      await call("reply", { markdown: "Done, but I was not allowed to run one tool." });
      return done(0, "replied", { permission_denials: [{ tool_name: "Bash" }, { tool_name: "Edit" }] });
    }
    default: {
      if (process.env.OASIS_DEMO_ASSETS && !tag) {
        // Demo mode (`scripts/dev-daemon.sh run --demo`): a scripted reply about 3 s after the ask.
        // A hand-over prompt carries the labelled transcript; Claude then reviews and adds tests.
        await new Promise((r) => setTimeout(r, 3000));
        const review = prompt.includes("Earlier in this thread");
        const files: string[] = [];
        let md: string;
        if (review) {
          md = ["Reviewed the retry option and added tests for it.", "", "- [x] 6 tests added", "- [x] All 6 pass", "- [x] Existing behaviour unchanged", "- [ ] Merge when you are ready"].join("\n");
        } else {
          const f = join(out, "retry-ui.png");
          writeFileSync(f, readFileSync(join(process.env.OASIS_DEMO_ASSETS, "retry-ui.png")));
          files.push(f);
          md = [
            "Added a `retries` option to p-limit. A failing job now retries before it rejects.", "",
            "- [x] `retries` option, default 0", "- [x] Rejects bad values", "- [x] Existing tests still pass", "",
            "```diff", "- ({concurrency, rejectOnClear = false} = concurrency);", "+ ({concurrency, rejectOnClear = false, retries = 0} = concurrency);",
            "+ for (let index = 0; index <= retries; index++) {", "```", "", `![Retries in the job queue](${f})`,
          ].join("\n");
        }
        await call("reply", { markdown: md, attachments: files });
        return done(0, "replied");
      }
      const two = tag === "reply-images";
      const a = join(out, "evidence-1.png");
      writeFileSync(a, Buffer.from(PNG_A, "base64"));
      const files = [a];
      let md = [
        `Done. You said: ${prompt.replace(/\[fake:[^\]]*\]/g, "").trim().slice(0, 200)}`,
        "",
        "| Check | Result |",
        "|---|---|",
        "| tests | pass |",
        "| build | pass |",
        "",
        "- [x] Fix the bug",
        "- [ ] Ship it",
        "",
        "```ts",
        "const answer = 42;",
        "```",
        "",
        `![Before](${a})`,
      ].join("\n");
      if (two) {
        const b = join(out, "evidence-2.png");
        writeFileSync(b, Buffer.from(PNG_B, "base64"));
        files.push(b);
        md += `\n\n![After](${b})`;
      }
      await call("reply", { markdown: md, attachments: files, pr_url: "https://github.com/acme/widgets/pull/42" });
      return done(0, "replied");
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`fake agent: ${(e as Error).message}\n`);
      process.exit(1);
    },
  );
}
