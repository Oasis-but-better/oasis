import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { DaemonClient } from "./client.ts";
import { statusText } from "./format.ts";
import type { PullRequest } from "../contract/index.ts";

const snapshot = { type: "snapshot", machine: {}, workspaces: [], tasks: [], prs: [], plans: [], plan_limits: [], usage: [], settings: {} };

let server: WebSocketServer | undefined;
afterEach(() => server?.close());

describe("TUI client", () => {
  it("reconnects after the daemon restarts and refreshes from the new snapshot", async () => {
    let hellos = 0;
    let sock: WebSocket | undefined;
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    server.on("connection", (ws) => {
      sock = ws;
      ws.on("message", () => {
        hellos += 1;
        ws.send(JSON.stringify({ ...snapshot, settings: { agent_provider: `p${hellos}` } }));
      });
    });
    await new Promise<void>((r) => server!.on("listening", () => r()));
    const port = (server.address() as { port: number }).port;
    const c = new DaemonClient({ url: `ws://127.0.0.1:${port}`, token: "t", appVersion: "0" });
    await c.connect();
    expect(c.state.settings.agent_provider).toBe("p1");
    sock!.close(1012);
    await new Promise<void>((r) => {
      const off = c.subscribe(() => !c.closed && c.state.settings.agent_provider === "p2" && (off(), r()));
    });
    expect(hellos).toBe(2);
    c.close();
  });

  it("shows the GitHub PR number, or the branch for a repo with no remote", () => {
    const prs = [{ id: 1, number: 8, branch: "b" }, { id: 2, branch: "smoke/x" }] as PullRequest[];
    expect(statusText({ kind: "prReady", pr: 1 }, prs)).toBe("PR #8 ready");
    expect(statusText({ kind: "merged", pr: 2 }, prs)).toBe("merged (branch smoke/x)");
    expect(statusText({ kind: "prReady", pr: 9 })).toBe("PR 9 ready");
  });
});

describe("readiness and keep awake frames", () => {
  it("state frames update readiness and keep awake", async () => {
    const { applyFrame, emptyState } = await import("./client.ts");
    const s = emptyState();
    const checks = [{ id: "sleep", title: "Sleep", status: "warn" as const, detail: "Sleeps after 1 min idle", hint: "sudo pmset -a sleep 0" }];
    expect(applyFrame(s, { type: "state", entity: "readiness", id: "global", value: { checks } })).toBe(true);
    expect(s.readiness).toEqual(checks);
    applyFrame(s, { type: "state", entity: "keep_awake", id: "global", value: { held: true, reason: "Working", on_battery: false } });
    expect(s.keepAwake?.held).toBe(true);
  });
});
