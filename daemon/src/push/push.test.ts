import { generateKeyPairSync, verify } from "node:crypto";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmp } from "../github/testkit.ts";
import { createBus } from "../core/bus.ts";
import { systemClock } from "../core/clock.ts";
import type { BusTopics } from "../core/index.ts";
import { memoryKeySource } from "../daemon/keys.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { hashToken, issueToken } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { JWT_TTL_MS, JwtCache, signJwt, type ApnsRequest, type ApnsTransport } from "./apns.ts";
import { createPushHandlers } from "./handlers.ts";
import { PUSH_CONFIG_ID, PUSH_DEVICES_ID, PUSH_KEY_ACCOUNT, PushService, type PushConfig, type PushDevices } from "./service.ts";

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PEM = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const TOKEN = "a".repeat(64);

let dir: string;
let store: Store;
let sent: ApnsRequest[];
let status: number;
let body: string;
let connected: boolean;
let deviceHash: string;

const transport: ApnsTransport = async (r) => (sent.push(r), { status, body });

function service(keys = memoryKeySource({ [PUSH_KEY_ACCOUNT]: PEM })) {
  return new PushService({ store, bus: createBus<BusTopics>(), keys, clock: systemClock, transport, appConnected: () => connected });
}

function setup(over: { enabled?: boolean; sandbox?: boolean; config?: boolean; device?: boolean } = {}) {
  if (over.enabled !== false) store.upsert("settings", SETTINGS_ID, { push_enabled: true });
  if (over.config !== false) store.upsert("settings", PUSH_CONFIG_ID, { key_id: "ABCDE12345", team_id: "TEAM123456", bundle_id: "dev.oasis.stub", sandbox: over.sandbox ?? true } satisfies PushConfig);
  if (over.device !== false) {
    const devices: PushDevices = { [deviceHash]: { token: TOKEN, environment: (over.sandbox ?? true) ? "development" : "production", updated_at: "2026-11-22T00:00:00Z" } };
    store.upsert("settings", PUSH_DEVICES_ID, devices);
  }
}

beforeEach(() => {
  dir = tmp("oasis-push-");
  store = new Store({ dataDir: dir });
  sent = [];
  status = 200;
  body = "";
  connected = false;
  deviceHash = hashToken(issueToken(store, "iphone"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("JWT", () => {
  it("signs ES256 that the public key verifies, with kid and iss", () => {
    const jwt = signJwt(PEM, "ABCDE12345", "TEAM123456", 1_700_000_000);
    const [h, c, s] = jwt.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "ABCDE12345" });
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({ iss: "TEAM123456", iat: 1_700_000_000 });
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
  });

  it("caches for 50 minutes", () => {
    const c = new JwtCache();
    const a = c.token(PEM, "ABCDE12345", "TEAM123456", 0);
    expect(c.token(PEM, "ABCDE12345", "TEAM123456", JWT_TTL_MS - 1)).toBe(a);
    expect(c.token(PEM, "ABCDE12345", "TEAM123456", JWT_TTL_MS + 1_000)).not.toBe(a);
  });
});

describe("PushService.notify", () => {
  const msg = { title: "PR ready", body: "Fix the login", route: "pr:3" };

  it("does nothing with push off, no key setup, no device or no Keychain key", async () => {
    setup({ enabled: false });
    await service().notify(msg);
    store.remove("settings", SETTINGS_ID);
    store.remove("settings", PUSH_CONFIG_ID);
    setup({ config: false });
    await service().notify(msg);
    setup({ device: false });
    store.remove("settings", PUSH_DEVICES_ID);
    await service().notify(msg);
    setup();
    await service(memoryKeySource()).notify(msg);
    expect(sent).toEqual([]);
  });

  it("skips while an app is connected", async () => {
    setup();
    connected = true;
    await service().notify(msg);
    expect(sent).toEqual([]);
  });

  it("sends to the sandbox host with the topic, a bearer token and no key in the body", async () => {
    setup();
    await service().notify({ ...msg, category: "approval", task: 7, call: "ap1" });
    expect(sent).toHaveLength(1);
    const r = sent[0]!;
    expect(r.host).toBe("api.sandbox.push.apple.com");
    expect(r.path).toBe(`/3/device/${TOKEN}`);
    expect(r.headers["apns-topic"]).toBe("dev.oasis.stub");
    expect(r.headers["apns-push-type"]).toBe("alert");
    expect(r.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const p = JSON.parse(r.body);
    expect(p.aps.alert).toEqual({ title: "PR ready", body: "Fix the login" });
    expect(p.aps.category).toBe("APPROVAL");
    expect(p).toMatchObject({ route: "pr:3", task: 7, call: "ap1" });
    expect(JSON.stringify(r)).not.toContain("PRIVATE KEY");
  });

  it("uses the production host and skips a device of the other environment", async () => {
    setup({ sandbox: false });
    await service().notify(msg);
    expect(sent[0]!.host).toBe("api.push.apple.com");
    sent = [];
    store.upsert("settings", PUSH_CONFIG_ID, { key_id: "ABCDE12345", team_id: "TEAM123456", bundle_id: "dev.oasis.stub", sandbox: true } satisfies PushConfig);
    await service().notify(msg);
    expect(sent).toEqual([]);
  });

  it("skips a revoked device and drops a 410 token", async () => {
    setup();
    status = 410;
    body = '{"reason":"Unregistered"}';
    await service().notify(msg);
    expect(sent).toHaveLength(1);
    expect(store.get<PushDevices>("settings", PUSH_DEVICES_ID)).toEqual({});
  });

  it("never throws when the transport fails", async () => {
    setup();
    const s = new PushService({ store, bus: createBus<BusTopics>(), keys: memoryKeySource({ [PUSH_KEY_ACCOUNT]: PEM }), clock: systemClock, transport: async () => { throw new Error("offline"); }, appConnected: () => false });
    await expect(s.notify(msg)).resolves.toBeUndefined();
    expect(Object.keys(store.get<PushDevices>("settings", PUSH_DEVICES_ID) ?? {})).toHaveLength(1);
  });
});

describe("PushService.start", () => {
  it("pushes approvals, PRs and stuck tasks, and skips a paused turn's end", async () => {
    setup();
    const bus = createBus<BusTopics>();
    const s = new PushService({ store, bus, keys: memoryKeySource({ [PUSH_KEY_ACCOUNT]: PEM }), clock: systemClock, transport, appConnected: () => false });
    store.upsert("tasks", "7", { id: 7, workspace: "w", title: "Fix login", status: { kind: "running", phase: "build" } });
    const stop = s.start();
    const ev = (session: string, body: Record<string, unknown>) => bus.emit("event", { seq: 1, ts: "t", session, ...body } as never);
    ev("agent:w", { type: "turn_started" });
    ev("agent:w", { type: "tool_call", call: "c1", tool: "oasis.request_approval", input: { id: "ap1", task: 7, command: "rm -rf build" } });
    ev("agent:w", { type: "turn_paused", waiting_for: "ap1" });
    ev("agent:w", { type: "turn_ended", tokens_in: 1, tokens_out: 1 });
    ev("worker:7", { type: "pr_opened", pr: 3, repo: "r", branch: "b", files: 1, check: "ok" });
    bus.emit("state", { entity: "task", id: "7", value: { id: 7, title: "Fix login", status: { kind: "stuck", reason: "check failed" } } as never });
    bus.emit("state", { entity: "task", id: "7", value: { id: 7, title: "Fix login", status: { kind: "stuck", reason: "check failed" } } as never });
    ev("agent:w", { type: "turn_started" });
    ev("agent:w", { type: "turn_ended", tokens_in: 1, tokens_out: 1 });
    await new Promise((r) => setTimeout(r, 50));
    stop();
    const titles = sent.map((r) => (JSON.parse(r.body) as { aps: { alert: { title: string; body: string } } }).aps.alert);
    expect(titles.map((t) => t.title)).toEqual(["Approval needed", "PR ready", "Task stuck", "w"]);
    expect(titles[0]!.body).not.toContain("rm -rf");
  });
});

describe("push handlers", () => {
  const keys = memoryKeySource();
  const handlers = () => createPushHandlers({ keys, changed: () => undefined });
  const find = (cmd: string) => handlers().find((h) => h.cmd === cmd) as never as { prepare?: (a: unknown) => Promise<void>; apply: (tx: Store, a: unknown, p: undefined, c: unknown) => unknown };
  const ctx = (device?: string) => ({ store, clock: systemClock, bus: createBus<BusTopics>(), ...(device ? { device } : {}) });

  it("push.register stores the token for the pairing and replaces a repeat", () => {
    find("push.register").apply(store, { token: TOKEN.toUpperCase(), environment: "development" }, undefined, ctx(deviceHash));
    const all = store.get<PushDevices>("settings", PUSH_DEVICES_ID)!;
    expect(all[deviceHash]!.token).toBe(TOKEN);
    expect(() => find("push.register").apply(store, { token: "zz", environment: "development" }, undefined, ctx(deviceHash))).toThrow("bad device token");
    expect(() => find("push.register").apply(store, { token: TOKEN, environment: "development" }, undefined, ctx())).toThrow("paired");
  });

  it("push.configure stores the key in the keychain and status only in settings", async () => {
    const h = find("push.configure");
    const fromPhone = h.prepare as unknown as (a: unknown, c: unknown) => Promise<unknown>;
    await expect(fromPhone({ key: PEM, key_id: "ABCDE12345", team_id: "TEAM123456" }, { source: "ios" })).rejects.toThrow("oasis terminal");
    expect(await keys.has(PUSH_KEY_ACCOUNT)).toBe(false);
    await expect(h.prepare!({ key: "nope", key_id: "ABCDE12345", team_id: "TEAM123456" })).rejects.toThrow("valid .p8");
    await expect(h.prepare!({ key: PEM, key_id: "short", team_id: "TEAM123456" })).rejects.toThrow("Key ID");
    const args = { key: PEM, key_id: "ABCDE12345", team_id: "TEAM123456" };
    await h.prepare!(args);
    expect(await keys.has(PUSH_KEY_ACCOUNT)).toBe(true);
    store.transaction((tx) => h.apply(tx as never, args, undefined, ctx()));
    expect(store.get("settings", SETTINGS_ID)).toEqual({ push: { configured: true, enabled: false, sandbox: true } });
    expect(JSON.stringify(store.get("settings", PUSH_CONFIG_ID))).not.toContain("PRIVATE");
    const rm = { remove: true };
    await h.prepare!(rm);
    store.transaction((tx) => h.apply(tx as never, rm, undefined, ctx()));
    expect(await keys.has(PUSH_KEY_ACCOUNT)).toBe(false);
    expect(store.get<{ push: unknown }>("settings", SETTINGS_ID)!.push).toEqual({ configured: false, enabled: false, sandbox: false });
  });
});
