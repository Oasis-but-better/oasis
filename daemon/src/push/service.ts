// Push notifications. The Mac sends straight to APNs when something needs the user and no app is connected.
// Off by default: with no key or with `push_enabled` off, every call here does nothing and raises no error.
// The .p8 key lives in the Keychain only. The store holds the non-secret setup (key id, team id, bundle id) and the
// device tokens. No frame, log line or error text carries the key.

import type { LogEvent, PushStatus, Settings, Task, Workspace } from "../contract/index.ts";
import type { Bus, Clock } from "../core/index.ts";
import type { KeySource } from "../daemon/keys.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { hashToken } from "../server/pairing.ts";
import type { Store, Tx } from "../store/index.ts";
import { APNS_HOST, APNS_SANDBOX_HOST, JwtCache, type ApnsTransport } from "./apns.ts";

export const PUSH_KEY_ACCOUNT = "apns-key";
export const PUSH_CONFIG_ID = "push:config";
export const PUSH_DEVICES_ID = "push:devices";
export const DEFAULT_BUNDLE_ID = "dev.oasis.stub";

/** Non-secret APNs setup. */
export interface PushConfig {
  key_id: string;
  team_id: string;
  bundle_id: string;
  sandbox: boolean;
}

export interface PushDevice {
  token: string;
  environment: "development" | "production";
  updated_at: string;
}

/** Registered devices by the hash of the pairing token that sent them. */
export type PushDevices = Record<string, PushDevice>;

export interface PushMessage {
  title: string;
  body: string;
  /** `approval` carries the Allow and Deny actions. */
  category?: "approval";
  /** Where a tap goes: `pr:<id>`, `task:<id>`, `workspace:<id>`. */
  route?: string;
  /** For the approval actions. */
  task?: number;
  call?: string;
  /** Same thread id groups a workspace's notifications. */
  thread?: string;
}

/** The status the app sees, from the stored setup and the toggle. */
export function pushStatus(tx: Pick<Tx, "get">, enabled: boolean | undefined): PushStatus {
  const c = tx.get<PushConfig>("settings", PUSH_CONFIG_ID);
  return { configured: !!c, enabled: enabled === true, sandbox: c?.sandbox ?? false };
}

export interface PushDeps {
  store: Store;
  bus: Bus;
  keys: KeySource;
  clock: Clock;
  transport: ApnsTransport;
  /** True while the phone app has an open socket: then it shows the news itself. */
  appConnected(): boolean;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class PushService {
  readonly jwt = new JwtCache();

  constructor(private readonly d: PushDeps) {}

  /** Send one notification to every registered device, if push is set up, on and no app is connected. */
  async notify(m: PushMessage): Promise<void> {
    try {
      await this.send(m);
    } catch {
      // A push failure never reaches the user as an error: the app still shows the event when it connects.
    }
  }

  private async send(m: PushMessage): Promise<void> {
    const { store } = this.d;
    if (store.get<Partial<Settings>>("settings", SETTINGS_ID)?.push_enabled !== true) return;
    const cfg = store.get<PushConfig>("settings", PUSH_CONFIG_ID);
    if (!cfg) return;
    if (this.d.appConnected()) return;
    const want = cfg.sandbox ? "development" : "production";
    const devices = Object.entries(store.get<PushDevices>("settings", PUSH_DEVICES_ID) ?? {}).filter(
      ([hash, dev]) => dev.environment === want && store.isTokenValid(hash),
    );
    if (devices.length === 0) return;
    const pem = await this.d.keys.get(PUSH_KEY_ACCOUNT);
    if (!pem) return;
    const jwt = this.jwt.token(pem, cfg.key_id, cfg.team_id, this.d.clock.now().getTime());
    const payload = JSON.stringify({
      aps: {
        alert: { title: m.title, body: m.body },
        sound: "default",
        ...(m.category ? { category: m.category.toUpperCase() } : {}),
        ...(m.thread ? { "thread-id": m.thread } : {}),
      },
      ...(m.route ? { route: m.route } : {}),
      ...(m.task !== undefined ? { task: m.task } : {}),
      ...(m.call ? { call: m.call } : {}),
    });
    for (const [hash, dev] of devices) {
      const res = await this.d
        .transport({
          host: cfg.sandbox ? APNS_SANDBOX_HOST : APNS_HOST,
          path: `/3/device/${dev.token}`,
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": cfg.bundle_id,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "content-type": "application/json",
          },
          body: payload,
        })
        .catch(() => undefined);
      if (!res) continue;
      if (res.status === 403) this.jwt.reset(); // an expired or bad provider token: sign a new one next time
      // 410: the app was removed or the token is stale. 400 BadDeviceToken: the token is for the other environment.
      if (res.status === 410 || (res.status === 400 && /BadDeviceToken/.test(res.body))) this.forget(hash);
    }
  }

  private forget(hash: string): void {
    const { store } = this.d;
    store.transaction((tx) => {
      const all = { ...(tx.get<PushDevices>("settings", PUSH_DEVICES_ID) ?? {}) };
      delete all[hash];
      tx.upsert("settings", PUSH_DEVICES_ID, all);
    });
  }

  /** Watch the session logs and task states; push what needs the user. Returns the unsubscribe. */
  start(): () => void {
    const { store, bus } = this.d;
    const paused = new Set<string>();
    const stuck = new Map<number, string>();
    const taskTitle = (id: number): string => store.get<Task>("tasks", String(id))?.title ?? `Task ${id}`;
    const wsName = (id: string): string => store.get<Workspace>("workspaces", id)?.name ?? id;

    const onEvent = (e: LogEvent): void => {
      if (e.session.startsWith("agent:")) {
        const ws = e.session.slice("agent:".length);
        if (e.type === "turn_started") paused.delete(e.session);
        else if (e.type === "turn_paused") paused.add(e.session);
        else if (e.type === "tool_call" && "tool" in e && e.tool === "oasis.request_approval") {
          const i = e.input as { id?: unknown; task?: unknown };
          if (typeof i.id === "string" && typeof i.task === "number") {
            void this.notify({
              title: "Approval needed", body: `${clip(taskTitle(i.task), 80)} waits on a command.`,
              category: "approval", route: `task:${i.task}`, task: i.task, call: i.id, thread: ws,
            });
          }
        } else if (e.type === "tool_call" && "tool" in e && e.tool === "oasis.ask_user") {
          void this.notify({ title: wsName(ws), body: "Oasis has a question for you.", route: `workspace:${ws}`, thread: ws });
        } else if (e.type === "turn_ended") {
          const waiting = paused.delete(e.session);
          if (!waiting && !e.interrupted) void this.notify({ title: wsName(ws), body: "Oasis finished its reply.", route: `workspace:${ws}`, thread: ws });
        }
        return;
      }
      if (!e.session.startsWith("worker:")) return;
      const task = Number(e.session.slice("worker:".length));
      if (e.type === "pr_opened") {
        void this.notify({ title: "PR ready", body: clip(taskTitle(task), 100), route: `pr:${e.pr}`, thread: `task-${task}` });
      } else if (e.type === "approval_request") {
        // A live runtime asks (approval-required / auto-edits modes only; auto mode never asks the phone). No action
        // category: the lock-screen Allow button answers `approval.allow`, not `task.approve`.
        void this.notify({ title: "Approval needed", body: `${clip(taskTitle(task), 60)}: ${clip(String(e.title), 80)}`, route: `task:${task}`, thread: `task-${task}` });
      } else if (e.type === "provider_error") {
        void this.notify({ title: "Provider error", body: `${clip(taskTitle(task), 60)}: ${e.provider} stopped (${clip(e.code, 40)}).`, route: `task:${task}`, thread: `task-${task}` });
      }
    };

    const onState = (s: { entity: string; id: string; value: unknown }): void => {
      if (s.entity !== "task") return;
      const t = s.value as Task;
      const kind = t.status.kind;
      if (kind === "stuck") {
        const reason = t.status.reason;
        if (stuck.get(t.id) === reason) return;
        stuck.set(t.id, reason);
        void this.notify({ title: "Task stuck", body: `${clip(t.title, 60)}: ${clip(reason, 80)}`, route: `task:${t.id}`, thread: `task-${t.id}` });
      } else stuck.delete(t.id);
    };

    const offs = [bus.on("event", onEvent), bus.on("state", onState)];
    return () => offs.forEach((o) => o());
  }
}

/** Hash helper re-exported so tests can seed a device the way the server keys it. */
export const deviceKey = hashToken;
