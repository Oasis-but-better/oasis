// The terminal's connection to the local daemon: the same WebSocket protocol as the iPhone app.
// `applyFrame` folds frames into `ClientState` (mutating it; `rev` counts changes for the UI).

import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type {
  AckFrame, ClientFrame, CommandArgs, CommandName, EnvState, KeepAwakeState, LogEvent, Machine, ReadinessCheck, Plan, PlanLimit, PullRequest, ServerFrame, Settings, Task,
  UsageSummary, Workspace,
} from "../contract/index.ts";

export interface Ack {
  ok: boolean;
  error?: string;
  result?: Record<string, unknown>;
}

export interface Commander {
  command<C extends CommandName>(cmd: C, args: CommandArgs<C>): Promise<Ack>;
}

export interface ClientState {
  rev: number;
  machine?: Machine;
  settings: Partial<Settings>;
  usage?: UsageSummary;
  workspaces: Workspace[];
  tasks: Task[];
  prs: PullRequest[];
  /** Every version, keyed `<id>:<version>`. */
  plans: Record<string, Plan>;
  planLimits: PlanLimit[];
  /** Readiness checks (sleep, autorestart, Tailscale, Keychain, autostart). */
  readiness: ReadinessCheck[];
  keepAwake?: KeepAwakeState;
  /** Log lines per session id, in `seq` order. */
  events: Record<string, LogEvent[]>;
  /** The reply being streamed, per session. Not stored by the daemon; dropped when the reply is final. */
  deltas: Record<string, { turn: number; text: string }>;
  /** `task.transcript` replies. */
  transcripts: Record<string, unknown[]>;
  /** The workspace environment by workspace id: names and status only. */
  env: Record<string, EnvState>;
}

export function emptyState(): ClientState {
  return { rev: 0, settings: {}, workspaces: [], tasks: [], prs: [], plans: {}, planLimits: [], readiness: [], events: {}, deltas: {}, transcripts: {}, env: {} };
}

function upsert<T>(list: T[], id: (x: T) => string, key: string, value: T | null): T[] {
  const rest = list.filter((x) => id(x) !== key);
  return value === null ? rest : [...rest, value];
}

/** Fold one server frame into the state. Returns true when something changed. */
export function applyFrame(s: ClientState, f: ServerFrame): boolean {
  switch (f.type) {
    case "snapshot":
      s.machine = f.machine;
      s.workspaces = f.workspaces;
      s.tasks = f.tasks;
      s.prs = f.prs;
      s.plans = Object.fromEntries(f.plans.map((p) => [`${p.id}:${p.version}`, p]));
      s.planLimits = f.plan_limits;
      s.usage = f.usage;
      s.settings = f.settings;
      s.readiness = f.readiness ?? [];
      s.keepAwake = f.keep_awake;
      s.env = f.env ?? {};
      break;
    case "event": {
      const list = (s.events[f.event.session] ??= []);
      const last = list[list.length - 1];
      if (last && f.event.seq <= last.seq) return false; // a replay overlap
      list.push(f.event);
      // The final text or the end of the turn replaces what was streaming.
      if (f.event.type === "assistant_text" || f.event.type === "turn_ended") delete s.deltas[f.event.session];
      break;
    }
    case "delta": {
      const cur = s.deltas[f.session];
      s.deltas[f.session] = cur && cur.turn === f.turn ? { turn: f.turn, text: cur.text + f.text } : { turn: f.turn, text: f.text };
      break;
    }
    case "state":
      switch (f.entity) {
        case "workspace": s.workspaces = upsert(s.workspaces, (w) => w.id, f.id, f.value as Workspace | null); break;
        case "task": s.tasks = upsert(s.tasks, (t) => String(t.id), f.id, f.value as Task | null); break;
        case "pr": s.prs = upsert(s.prs, (p) => String(p.id), f.id, f.value as PullRequest | null); break;
        case "plan":
          if (f.value === null) delete s.plans[f.id];
          else s.plans[f.id] = f.value as Plan;
          break;
        case "plan_limit": {
          const v = f.value as PlanLimit | null;
          s.planLimits = v === null ? s.planLimits.filter((p) => `${p.provider}:${p.group ?? ""}` !== f.id) : upsert(s.planLimits, (p) => `${p.provider}:${p.group ?? ""}`, f.id, v);
          break;
        }
        case "setting": if (f.value !== null && typeof f.value === "object") s.settings = f.value as Partial<Settings>; break;
        case "readiness": s.readiness = (f.value as { checks: ReadinessCheck[] } | null)?.checks ?? []; break;
        case "keep_awake": s.keepAwake = (f.value as KeepAwakeState | null) ?? undefined; break;
        case "env": if (f.value === null) delete s.env[f.id]; else s.env[f.id] = f.value as EnvState; break;
        case "transcript": s.transcripts[f.id] = (f.value as { events: unknown[] }).events; break;
        default: return false;
      }
      break;
    default:
      return false;
  }
  s.rev++;
  return true;
}

export interface ClientOptions {
  url: string;
  token: string;
  appVersion: string;
  /** A task token (`OASIS_TASK_TOKEN`): the daemon sends no snapshot, so `connect` resolves once the socket is open. */
  noSnapshot?: boolean;
}

export class DaemonClient implements Commander {
  readonly state = emptyState();
  private ws: WebSocket | undefined;
  private waiting = new Map<string, (a: AckFrame) => void>();
  /** Output of `env.run` commands in flight, by command id. */
  private runSinks = new Map<string, (chunk: string) => void>();
  private listeners = new Set<() => void>();
  closed = false;
  private userClosed = false;

  constructor(private readonly opts: ClientOptions) {}

  /** The daemon went away (a restart): try again every 1 to 5 s until it is back, then refresh from the snapshot. */
  private reconnect(delay = 1000): void {
    if (this.userClosed) return;
    setTimeout(() => {
      if (this.userClosed) return;
      this.connect().then(
        () => {
          this.closed = false;
          for (const l of this.listeners) l();
        },
        (e: unknown) => {
          if (e instanceof Error && e.message === "unpaired") return; // a revoked token will not come back
          this.reconnect(Math.min(delay * 2, 5000));
        },
      );
    }, delay);
  }

  /** Opens the socket and resolves once the snapshot arrived. Rejects with `unpaired` when the token is not valid. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.opts.url);
      this.ws = ws;
      let ready = false;
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", token: this.opts.token, app_version: this.opts.appVersion, cursors: {} } satisfies ClientFrame));
        if (this.opts.noSnapshot) {
          ready = true;
          resolve();
        }
      });
      ws.on("message", (data) => {
        const f = JSON.parse(String(data)) as ServerFrame;
        if (f.type === "ack") return void this.waiting.get(f.id)?.(f);
        if (f.type === "run") return void this.runSinks.get(f.id)?.(f.chunk);
        if (f.type === "error") {
          if (!ready) reject(new Error(f.code));
          else for (const [id, w] of this.waiting) w({ type: "ack", id, ok: false, error: f.code });
          return;
        }
        if (applyFrame(this.state, f)) for (const l of this.listeners) l();
        if (f.type === "snapshot" && !ready) {
          ready = true;
          resolve();
        }
      });
      ws.on("error", (e) => {
        if (!ready) reject(e);
      });
      ws.on("close", (code) => {
        this.closed = true;
        for (const [id, w] of this.waiting) w({ type: "ack", id, ok: false, error: "disconnected from the daemon" });
        if (!ready) reject(new Error(code === 4401 ? "unpaired" : "closed"));
        else if (!this.opts.noSnapshot) this.reconnect();
        for (const l of this.listeners) l();
      });
    });
  }

  command<C extends CommandName>(cmd: C, args: CommandArgs<C>, onRun?: (chunk: string) => void): Promise<Ack> {
    const id = randomUUID();
    return new Promise((resolve) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return resolve({ ok: false, error: "not connected to the daemon" });
      if (onRun) this.runSinks.set(id, onRun);
      this.waiting.set(id, (a) => {
        this.waiting.delete(id);
        this.runSinks.delete(id);
        resolve({ ok: a.ok, ...(a.error ? { error: a.error } : {}), ...(a.result ? { result: a.result } : {}) });
      });
      ws.send(JSON.stringify({ type: "command", id, cmd, args }));
    });
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close(): void {
    this.userClosed = true;
    this.ws?.close();
  }
}

/** Pair this process with a code from the local store; resolves to the device token. */
export function pairWithCode(url: string, code: string, device: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => ws.send(JSON.stringify({ type: "pair", code, device } satisfies ClientFrame)));
    ws.on("message", (data) => {
      const f = JSON.parse(String(data)) as ServerFrame;
      if (f.type === "paired") {
        ws.close();
        resolve(f.token);
      } else if (f.type === "error") {
        ws.close();
        reject(new Error(f.code));
      }
    });
    ws.on("error", reject);
    ws.on("close", () => reject(new Error("closed before pairing")));
  });
}
