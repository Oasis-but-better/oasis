import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import type { CliContext } from "../cli/context.ts";
import { coreActions, optionalCliActions } from "../cli/installers.ts";
import { resolvePaths } from "../cli/paths.ts";
import { fixedClock } from "../core/clock.ts";
import { Store } from "../store/index.ts";
import { emptyState, type DaemonClient } from "./client.ts";
import { App, unreadCounts } from "./App.tsx";
import { MachineLane, formatUptime } from "./Machine.tsx";
import { Settings } from "./Settings.tsx";
import { ServicesContext, type Services } from "./services.ts";
import { Pick, TextField, TypingContext } from "./ui.tsx";
import { Workspaces } from "./Workspaces.tsx";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const ENTER = "\r";
const DOWN = "\x1B[B";
const RIGHT = "\x1B[C";
const LEFT = "\x1B[D";
const SECRET = "sk-topsecret-9f3a";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function services(): Services {
  const dir = mkdtempSync(join(tmpdir(), "oasis-tui-"));
  dirs.push(dir);
  const paths = resolvePaths({ OASIS_HOME: dir });
  return {
    ctx: {
      paths,
      version: "0.0.0",
      clock: fixedClock(),
      runner: { run: async () => ({ code: 1, stdout: "", stderr: "" }) },
    } as unknown as CliContext,
    connect: async () => { throw new Error("not used"); },
    exit: () => {},
  };
}

function fakeClient(over: Partial<DaemonClient["state"]> = {}): { client: DaemonClient; calls: { cmd: string; args: unknown }[] } {
  const calls: { cmd: string; args: unknown }[] = [];
  const state = { ...emptyState(), ...over };
  const client = {
    state,
    closed: false,
    async command(cmd: string, args: unknown) {
      calls.push({ cmd, args });
      return { ok: true };
    },
    readInboxThreads: async () => ({ ok: true }),
    readInboxThread: async () => ({ ok: true }),
    readInboxSession: async () => ({ ok: true }),
    subscribe: () => () => {},
    connect: async () => {},
    close: () => {},
  } as unknown as DaemonClient;
  return { client, calls };
}

const wrap = (svc: Services, node: React.ReactNode) => (
  <ServicesContext.Provider value={svc}>
    <TypingContext.Provider value={{ current: 0 }}>{node}</TypingContext.Provider>
  </ServicesContext.Provider>
);

describe("TextField", () => {
  it("never draws a hidden value, and submits the real one", async () => {
    let got: string | undefined;
    const { stdin, frames, lastFrame } = render(wrap(services(), <TextField label="Secret:" hidden onSubmit={(v) => (got = v)} />));
    stdin.write(SECRET);
    await wait();
    expect(lastFrame()).toContain("•".repeat(SECRET.length));
    stdin.write(ENTER);
    await wait();
    expect(got).toBe(SECRET);
    expect(frames.some((f) => f.includes(SECRET))).toBe(false);
  });

  it("shows a plain value and handles backspace", async () => {
    const { stdin, lastFrame } = render(wrap(services(), <TextField label="Name:" onSubmit={() => {}} />));
    stdin.write("abc");
    await wait();
    stdin.write("\x7f");
    await wait();
    expect(lastFrame()).toContain("ab");
    expect(lastFrame()).not.toContain("abc");
  });

  it("@ opens the picker only at the start of a word", async () => {
    const at: string[] = [];
    const { stdin, lastFrame } = render(wrap(services(), <TextField label="Reply:" onSubmit={() => {}} onAt={(v) => at.push(v)} />));
    stdin.write("me");
    await wait();
    stdin.write("@");
    await wait();
    stdin.write("x.dev ");
    await wait();
    expect(lastFrame()).toContain("me@x.dev");
    expect(at).toEqual([]);
    stdin.write("@");
    await wait();
    expect(at).toEqual(["me@x.dev "]);
  });
});

describe("Pick", () => {
  it("filters with / and selects the match", async () => {
    let picked: string | undefined;
    const { stdin, lastFrame } = render(wrap(services(), <Pick items={["alpha", "beta", "gamma"]} match={(s) => s} render={(s) => <Text>{s}</Text>} onSelect={(s) => (picked = s)} />));
    stdin.write("/");
    await wait();
    stdin.write("gam");
    await wait();
    expect(lastFrame()).toContain("(1/3)");
    expect(lastFrame()).not.toContain("beta");
    stdin.write(ENTER);
    await wait();
    stdin.write(ENTER);
    await wait();
    expect(picked).toBe("gamma");
  });

  it("navigates forward with Right arrow and back with Left arrow", async () => {
    let picked: string | undefined;
    let backed = false;
    const { stdin } = render(
      wrap(services(), <Pick items={["one", "two"]} render={(s) => <Text>{s}</Text>} onSelect={(s) => (picked = s)} onCancel={() => (backed = true)} />),
    );
    stdin.write(RIGHT);
    await wait();
    expect(picked).toBe("one");
    stdin.write(LEFT);
    await wait();
    expect(backed).toBe(true);
  });
});

describe("Settings TUI", () => {
  it("renders Agent Quotas & CLIs and triggers full refresh", async () => {
    const { client, calls } = fakeClient({
      githubLogin: "octocat",
      workerClis: [{ provider: "claude-code", installed: true, signed_in: true, email: "me@example.com", plan: "Max", checked_at: "2026-11-26T00:00:00Z" }],
      planLimits: [{ provider: "claude-code", plan: "Max", windows: [{ window: "5h", used: 0.42, resets_at: "2026-11-26T05:00:00Z" }], read_at: "2026-11-26T00:00:00Z" }],
    });
    const { stdin, lastFrame } = render(wrap(services(), <Settings client={client} initialPage="clis" onBack={() => {}} />));
    await wait();
    const frame = lastFrame()!;
    expect(frame).toContain("Agent Quotas & CLIs");
    expect(frame).toContain("@octocat");
    expect(frame).toContain("me@example.com");
    expect(frame).toContain("5h 42%");
    stdin.write(ENTER);
    await wait();
    expect(calls).toContainEqual({ cmd: "refresh", args: { what: ["worker_clis", "tools", "limits"] } });
  });

  it("updates GitHub merge defaults via settings.update", async () => {
    const { client, calls } = fakeClient({ settings: { merge_method: "squash", delete_branch: true } });
    const { stdin, lastFrame } = render(wrap(services(), <Settings client={client} initialPage="github" onBack={() => {}} />));
    await wait();
    expect(lastFrame()).toContain("GitHub merge defaults");
    stdin.write(DOWN);
    await wait();
    stdin.write(ENTER);
    await wait();
    expect(calls).toContainEqual({ cmd: "settings.update", args: { merge_method: "merge" } });
  });
});

describe("iPhone terminal TUI", () => {
  it("turns on, approves and revokes on this Mac", async () => {
    const svc = services();
    const { client, calls } = fakeClient();
    const open = () => new Store({ dataDir: svc.ctx.paths.data });
    let store = open();
    store.requestTerminal("nPhone", "iphone");
    store.close();
    const { stdin, lastFrame, unmount } = render(wrap(svc, <Settings client={client} onBack={() => {}} initialPage="terminal" />));
    await wait();
    expect(lastFrame()).toContain("iPhone terminal: off");
    expect(lastFrame()).toContain("pending");
    stdin.write(ENTER);
    await wait();
    expect(lastFrame()).toContain("iPhone terminal: on");
    stdin.write(DOWN);
    await wait();
    stdin.write(ENTER);
    await wait();
    store = open();
    expect([store.terminalEnabled(), store.terminalNode("nPhone")!.status]).toEqual([true, "approved"]);
    store.close();
    stdin.write("x");
    await wait();
    store = open();
    expect(store.terminalNode("nPhone")!.status).toBe("revoked");
    store.close();
    unmount();
    expect(calls).toEqual([]);
  });
});

describe("Workspaces TUI", () => {
  it("filters workspaces with /", async () => {
    const { client } = fakeClient({
      workspaces: [
        { id: "pebble", name: "Pebble", folder: "/tmp/pebble", repos: [], archived: false },
        { id: "atlas", name: "Atlas", folder: "/tmp/atlas", repos: [], archived: false },
      ],
    });
    const { stdin, lastFrame } = render(wrap(services(), <Workspaces client={client} onBack={() => {}} />));
    await wait();
    stdin.write("/");
    await wait();
    stdin.write("atlas");
    await wait();
    expect(lastFrame()).toContain("Atlas");
    expect(lastFrame()).not.toContain("Pebble");
  });

  it("renders Daemon & logs page in Settings", async () => {
    const { client } = fakeClient();
    const { lastFrame } = render(wrap(services(), <Settings client={client} initialPage="daemon" onBack={() => {}} />));
    await wait();
    const frame = lastFrame()!;
    expect(frame).toContain("Daemon & logs");
    expect(frame).toContain("Restart daemon");
  });
});

describe("Setup installers", () => {
  it("builds core install/login actions and optional skippable CLI + skills actions", () => {
    const core = coreActions([
      { id: "gh", label: "gh", status: "missing", detail: "not installed", required: false },
      { id: "tailscale", label: "Tailscale", status: "warn", detail: "not signed in", required: false },
    ]);
    expect(core.map((a) => a.id)).toEqual(["install-gh", "open-tailscale"]);

    const opt = optionalCliActions([
      { id: "claude", label: "Claude Code", status: "warn", detail: "installed, not logged in", required: false },
      { id: "codex", label: "Codex", status: "missing", detail: "not installed", required: false },
    ], "/tmp/user", "/tmp/nonexistent-skills");
    expect(opt.map((a) => a.id)).toEqual(["login-claude", "install-codex", "install-skills"]);
  });
});

const EVIDENCE = join(process.env.HOME ?? "", "Scratch/oasis/evidence-tui");
function shot(name: string, frame: string | undefined) {
  if (!process.env.OASIS_TUI_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, name), `${frame ?? ""}\n`);
}

const machineState: Partial<DaemonClient["state"]> = {
  machine: { id: "m1", name: "Mac mini", model: "Mac mini", host: "mini.tail1234.ts.net", version: "0.4.0", started_at: "2026-12-03T00:00:00Z", tailnet: "tail1234.ts.net" },
  keepAwake: { held: true, reason: "agents running", on_battery: false },
  githubLogin: "octocat",
  workerClis: [
    { provider: "claude-code", installed: true, signed_in: true, email: "me@example.com", plan: "Max", checked_at: "2026-12-03T00:00:00Z" },
    { provider: "codex", installed: true, signed_in: false, checked_at: "2026-12-03T00:00:00Z" },
    { provider: "antigravity", installed: false, signed_in: false, checked_at: "2026-12-03T00:00:00Z" },
  ],
  workspaces: [
    { id: "pebble", name: "Pebble", folder: "/tmp/pebble", repos: [{ id: "a/b", workspace: "pebble", path: "/tmp/pebble/b", check: null, default_branch: "main" }], archived: false },
    { id: "atlas", name: "Atlas", folder: "/tmp/atlas", repos: [], archived: false },
  ],
};

describe("Machine lane", () => {
  it("renders status, agents, GitHub and workspaces with repo counts", async () => {
    const { client } = fakeClient(machineState);
    const { lastFrame } = render(wrap(services(), <MachineLane client={client} unread={() => 0} onOpenWorkspace={() => {}} onNewWorkspace={() => {}} onPair={() => {}} onSettings={() => {}} />));
    await wait();
    const f = lastFrame()!;
    shot("machine-lane.txt", f);
    expect(f).not.toContain("Mac mini · Mac mini");
    for (const t of ["Mac mini", "v0.4.0", "tail1234.ts.net", "holding (agents running)", "signed in (me@example.com · Max)", "installed, not signed in", "not installed", "@octocat", "later", "off", "Pebble", "1 repo", "Atlas", "0 repos", "+ New workspace", "Pair device"]) expect(f).toContain(t);
  });

  it("opens a workspace and fires New workspace and Pair device", async () => {
    const { client } = fakeClient(machineState);
    const got: string[] = [];
    const { stdin } = render(wrap(services(), <MachineLane client={client} unread={() => 0} onOpenWorkspace={(id) => got.push(`open:${id}`)} onNewWorkspace={() => got.push("new")} onPair={() => got.push("pair")} onSettings={() => got.push("settings")} />));
    await wait();
    stdin.write(ENTER);
    await wait();
    stdin.write(DOWN);
    await wait();
    stdin.write(DOWN);
    await wait();
    stdin.write(ENTER);
    await wait();
    stdin.write(DOWN);
    await wait();
    stdin.write(ENTER);
    await wait();
    expect(got).toEqual(["open:pebble", "new", "pair"]);
  });

  it("formats uptime", () => {
    expect(formatUptime("2026-12-03T00:00:00Z", Date.parse("2026-12-03T02:05:00Z"))).toBe("2h 5m");
    expect(formatUptime(undefined)).toBeUndefined();
  });
});

describe("Shell lanes", () => {
  const shell = (state: Partial<DaemonClient["state"]>) => {
    const { client } = fakeClient(state);
    const svc = { ...services(), connect: async () => client };
    return render(<App services={svc} initial="machine" />);
  };

  it("switches lanes with 1, 2, 3 and opens Settings with s", async () => {
    const { stdin, lastFrame } = shell(machineState);
    await wait(80);
    expect(lastFrame()).toContain("Machine · workspace: Pebble");
    shot("shell-machine.txt", lastFrame());
    stdin.write("3");
    await wait();
    expect(lastFrame()).toContain("Inbox");
    shot("shell-inbox.txt", lastFrame());
    stdin.write("2");
    await wait();
    expect(lastFrame()).toContain("Workspace · workspace: Pebble");
    shot("shell-workspace.txt", lastFrame());
    stdin.write("s");
    await wait();
    expect(lastFrame()).toContain("Run setup wizard");
    shot("settings-menu.txt", lastFrame());
    stdin.write(LEFT);
    await wait();
    expect(lastFrame()).toContain("Workspace · workspace: Pebble");
    stdin.write("1");
    await wait();
    expect(lastFrame()).toContain("Daemon");
  });

  it("picks a workspace with w and shows unread counts", async () => {
    const threads = [{ workspace: "atlas", unread: true }, { workspace: "atlas", unread: true }, { workspace: "pebble", unread: false }];
    const { stdin, lastFrame } = shell({ ...machineState, ...({ threads } as object) });
    await wait(80);
    stdin.write("w");
    await wait();
    expect(lastFrame()).toContain("Switch workspace");
    expect(lastFrame()).toContain("2 unread");
    shot("shell-picker.txt", lastFrame());
    stdin.write(DOWN);
    await wait();
    stdin.write(ENTER);
    await wait();
    expect(lastFrame()).toContain("Workspace · workspace: Atlas");
  });

  it("counts zero unread without snapshot.threads", () => {
    expect(unreadCounts(fakeClient().client)("atlas")).toBe(0);
  });
});
