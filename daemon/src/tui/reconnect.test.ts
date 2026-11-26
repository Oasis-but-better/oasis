import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { DaemonClient } from "./client.ts";

const snapshot = { type: "snapshot", machine: {}, workspaces: [], plan_limits: [], settings: {}, peers: [] };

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
        ws.send(JSON.stringify({ ...snapshot, settings: { user_name: `u${hellos}` } }));
      });
    });
    await new Promise<void>((r) => server!.on("listening", () => r()));
    const port = (server.address() as { port: number }).port;
    const c = new DaemonClient({ url: `ws://127.0.0.1:${port}`, token: "t", appVersion: "0" });
    await c.connect();
    expect(c.state.settings.user_name).toBe("u1");
    sock!.close(1012);
    await new Promise<void>((r) => {
      const off = c.subscribe(() => !c.closed && c.state.settings.user_name === "u2" && (off(), r()));
    });
    expect(hellos).toBe(2);
    c.close();
  });
});

describe("readiness and keep awake frames", () => {
  it("state frames update readiness and keep awake", async () => {
    const { applyFrame, emptyState } = await import("./client.ts");
    const s = emptyState();
    const checks = [{ id: "sleep", title: "Sleep", status: "warn" as const, detail: "Sleeps after 1 min idle", hint: "sudo pmset -a sleep 0" }];
    expect(applyFrame(s, { type: "state", entity: "readiness", id: "global", value: { checks } })).toBe(true);
    expect(s.readiness).toEqual(checks);
    applyFrame(s, { type: "state", entity: "keep_awake", id: "global", value: { held: true, reason: "Always on", on_battery: false } });
    expect(s.keepAwake?.held).toBe(true);
  });
});
