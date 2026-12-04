// The terminal's WebSocket client to the local daemon.

import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type {
  AckFrame, ClientFrame, CommandArgs, CommandName, KeepAwakeState, Machine, PlanLimit,
  FsChunk, FsDir, InboxFilter, InboxSession, InboxThreadView, InboxThreadsPage, Message, ReadinessCheck, Thread, RepoGraphPage, RepoOverview, ServerFrame, Settings, ToolStatus, WorkerCliStatus, Workspace, WorkspaceInspect,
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
  workspaces: Workspace[];
  planLimits: PlanLimit[];
  workerClis: WorkerCliStatus[];
  tools: ToolStatus[];
  readiness: ReadinessCheck[];
  keepAwake?: KeepAwakeState;
  githubLogin?: string;
  repoOverviews: Record<string, RepoOverview>;
  workspaceInspects: Record<string, WorkspaceInspect>;
  /** Read replies for the Workspace lane, keyed by the frame id (`fs.list`: `<ws>|<path>`, `fs.read`: `<ws>|<path>|<offset>`, `repo.graph`: `<ws>|<repo>|<cursor or 0>`). */
  fsDirs: Record<string, FsDir>;
  fsFiles: Record<string, FsChunk>;
  repoGraphs: Record<string, RepoGraphPage>;
  /** Inbox: every thread the daemon has sent us (snapshot, `thread` frames, read replies), messages by thread id, session details by thread id. */
  threads: Thread[];
  messages: Record<string, Message[]>;
  inboxSessions: Record<string, InboxSession>;
}

export function emptyState(): ClientState {
  return {
    rev: 0,
    settings: {},
    workspaces: [],
    planLimits: [],
    workerClis: [],
    tools: [],
    readiness: [],
    repoOverviews: {},
    workspaceInspects: {},
    fsDirs: {},
    fsFiles: {},
    repoGraphs: {},
    threads: [],
    messages: {},
    inboxSessions: {},
  };
}

const byTime = (a: Thread, b: Thread) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0);

function putThread(s: ClientState, t: Thread): void {
  s.threads = [...s.threads.filter((x) => x.id !== t.id), t].sort(byTime);
}

function putMessage(s: ClientState, m: Message): void {
  s.messages = { ...s.messages, [m.thread]: [...(s.messages[m.thread] ?? []).filter((x) => x.id !== m.id), m].sort((a, b) => a.seq - b.seq) };
}

function upsert<T>(list: T[], id: (x: T) => string, key: string, value: T | null): T[] {
  const rest = list.filter((x) => id(x) !== key);
  return value === null ? rest : [...rest, value];
}

export function applyFrame(s: ClientState, f: ServerFrame): boolean {
  switch (f.type) {
    case "snapshot":
      s.machine = f.machine;
      s.workspaces = f.workspaces;
      s.planLimits = f.plan_limits;
      s.settings = f.settings;
      s.workerClis = f.worker_clis ?? [];
      s.tools = f.tools ?? [];
      s.readiness = f.readiness ?? [];
      s.keepAwake = f.keep_awake;
      s.githubLogin = f.github_login;
      s.threads = [...(f.threads ?? [])].sort(byTime);
      break;
    case "state":
      switch (f.entity) {
        case "workspace": s.workspaces = upsert(s.workspaces, (w) => w.id, f.id, f.value as Workspace | null); break;
        case "plan_limit": {
          const v = f.value as PlanLimit | null;
          s.planLimits = v === null
            ? s.planLimits.filter((p) => `${p.provider}:${p.group ?? ""}` !== f.id)
            : upsert(s.planLimits, (p) => `${p.provider}:${p.group ?? ""}`, f.id, v);
          break;
        }
        case "worker_cli": s.workerClis = upsert(s.workerClis, (c) => c.provider, f.id, f.value as WorkerCliStatus | null); break;
        case "tool": s.tools = upsert(s.tools, (t) => t.name, f.id, f.value as ToolStatus | null); break;
        case "setting": if (f.value !== null && typeof f.value === "object") s.settings = f.value as Partial<Settings>; break;
        case "readiness": s.readiness = (f.value as { checks: ReadinessCheck[] } | null)?.checks ?? []; break;
        case "keep_awake": s.keepAwake = (f.value as KeepAwakeState | null) ?? undefined; break;
        case "github_login": s.githubLogin = typeof f.value === "string" ? f.value : undefined; break;
        case "repo_overview":
          if (f.value && typeof f.value === "object") s.repoOverviews = { ...s.repoOverviews, [f.id]: f.value as RepoOverview };
          break;
        case "workspace_inspect":
          if (f.value && typeof f.value === "object") s.workspaceInspects = { ...s.workspaceInspects, [f.id]: f.value as WorkspaceInspect };
          break;
        case "fs_dir":
          if (f.value && typeof f.value === "object") s.fsDirs = { ...s.fsDirs, [f.id]: f.value as FsDir };
          break;
        case "fs_file":
          if (f.value && typeof f.value === "object") s.fsFiles = { ...s.fsFiles, [f.id]: f.value as FsChunk };
          break;
        case "repo_graph":
          if (f.value && typeof f.value === "object") s.repoGraphs = { ...s.repoGraphs, [f.id]: f.value as RepoGraphPage };
          break;
        case "thread":
          if (f.value === null) {
            s.threads = s.threads.filter((t) => t.id !== f.id);
            const { [f.id]: _gone, ...rest } = s.messages;
            s.messages = rest;
          } else putThread(s, f.value as Thread);
          break;
        case "message":
          if (f.value && typeof f.value === "object") putMessage(s, f.value as Message);
          break;
        case "inbox_threads":
          if (f.value && typeof f.value === "object") for (const t of (f.value as InboxThreadsPage).threads) putThread(s, t);
          break;
        case "inbox_thread":
          if (f.value && typeof f.value === "object") {
            const v = f.value as InboxThreadView;
            putThread(s, v.thread);
            s.messages = { ...s.messages, [v.thread.id]: [...v.messages].sort((a, b) => a.seq - b.seq) };
          }
          break;
        case "inbox_session":
          if (f.value && typeof f.value === "object") s.inboxSessions = { ...s.inboxSessions, [f.id]: f.value as InboxSession };
          break;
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
}

export class DaemonClient implements Commander {
  readonly state = emptyState();
  private ws: WebSocket | undefined;
  private waiting = new Map<string, (a: AckFrame) => void>();
  private listeners = new Set<() => void>();
  closed = false;
  private userClosed = false;

  constructor(private readonly opts: ClientOptions) {}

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
          if (e instanceof Error && e.message === "unpaired") return;
          this.reconnect(Math.min(delay * 2, 5000));
        },
      );
    }, delay);
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.opts.url);
      this.ws = ws;
      let ready = false;
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", token: this.opts.token, app_version: this.opts.appVersion } satisfies ClientFrame));
      });
      ws.on("message", (data) => {
        const f = JSON.parse(String(data)) as ServerFrame;
        if (f.type === "ack") return void this.waiting.get(f.id)?.(f);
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
        else this.reconnect();
        for (const l of this.listeners) l();
      });
    });
  }

  command<C extends CommandName>(cmd: C, args: CommandArgs<C>): Promise<Ack> {
    const id = randomUUID();
    return new Promise((resolve) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return resolve({ ok: false, error: "not connected to the daemon" });
      this.waiting.set(id, (a) => {
        this.waiting.delete(id);
        resolve({ ok: a.ok, ...(a.error ? { error: a.error } : {}), ...(a.result ? { result: a.result } : {}) });
      });
      ws.send(JSON.stringify({ type: "command", id, cmd, args }));
    });
  }

  /** Read helpers: the reply arrives as a state frame that fills `state.threads`, `state.messages`, `state.inboxSessions`. */
  readInboxThreads(workspace: string | undefined, filter: InboxFilter): Promise<Ack> {
    return this.command("inbox.threads", { ...(workspace ? { workspace } : {}), filter });
  }

  readInboxThread(thread: string): Promise<Ack> {
    return this.command("inbox.thread", { thread });
  }

  readInboxSession(thread: string): Promise<Ack> {
    return this.command("inbox.session", { thread });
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
