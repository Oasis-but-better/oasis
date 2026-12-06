import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decide, parseState, profilePolicy, readPolicy, runPower, staticSettings, tick } from "./power.ts";
import type { PowerPolicy, PowerState } from "./power.ts";
import { bad, fakeRunner, makeCtx, ok, scriptedIo, tmpRoot } from "./testkit.ts";

const root = tmpRoot();
const laptop = (o: Partial<PowerState> = {}): PowerState => ({ kind: "laptop", source: "power", lidClosed: false, batteryPercent: 80, ...o });
const desktop: PowerState = { kind: "desktop", source: "power", lidClosed: false, batteryPercent: null };

describe("decide", () => {
  const server = profilePolicy("server");
  const cases: [string, PowerState, PowerPolicy, 0 | 1][] = [
    ["server laptop on power, lid open", laptop(), server, 1],
    ["server laptop on power, lid closed", laptop({ lidClosed: true }), server, 1],
    ["server laptop on battery, lid open", laptop({ source: "battery" }), server, 1],
    ["server laptop on battery, lid closed", laptop({ source: "battery", lidClosed: true }), server, 0],
    ["server laptop on battery below floor, lid open", laptop({ source: "battery", batteryPercent: 19 }), server, 0],
    ["server laptop on battery at floor", laptop({ source: "battery", batteryPercent: 20 }), server, 1],
    ["laptop profile on power", laptop(), profilePolicy("laptop"), 0],
    ["laptop profile lid closed", laptop({ lidClosed: true }), profilePolicy("laptop"), 0],
    ["always on battery, lid closed", laptop({ source: "battery", lidClosed: true }), profilePolicy("always"), 1],
    ["always on battery below floor", laptop({ source: "battery", lidClosed: true, batteryPercent: 5 }), profilePolicy("always"), 0],
    ["always on power ignores floor", laptop({ batteryPercent: 5 }), profilePolicy("always"), 1],
    ["desktop, server", desktop, server, 1],
    ["desktop ignores lidClosed", { ...desktop, lidClosed: true }, { ...server, power: { ...server.power, lidOpen: "awake", lidClosed: "sleep" } }, 1],
    ["desktop, laptop profile", desktop, profilePolicy("laptop"), 0],
    ["unknown battery percent does not trip the floor", laptop({ source: "battery", batteryPercent: null }), server, 1],
  ];
  it.each(cases)("%s", (_n, state, policy, want) => expect(decide(state, policy)).toEqual({ disablesleep: want }));
});

describe("pmset parsing and static settings", () => {
  it("reads kind, source, lid and percent", () => {
    const batt = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t57%; discharging; 3:10 remaining";
    expect(parseState(batt, '"AppleClamshellState" = Yes')).toEqual({ kind: "laptop", source: "battery", lidClosed: true, batteryPercent: 57 });
    expect(parseState("Now drawing from 'AC Power'\n", "")).toEqual({ kind: "desktop", source: "power", lidClosed: false, batteryPercent: null });
  });
  it("desktop server: autorestart, womp, no battery settings", () => {
    const s = staticSettings(profilePolicy("server"), "desktop");
    expect(s).toContainEqual(["-a", "autorestart", "1"]);
    expect(s).toContainEqual(["-a", "womp", "1"]);
    expect(s).toContainEqual(["-c", "sleep", "0"]);
    expect(s.some((a) => a[0] === "-b")).toBe(false);
  });
  it("laptop profile sets no awake settings", () => {
    const s = staticSettings(profilePolicy("laptop"), "laptop");
    expect(s).not.toContainEqual(["-a", "disksleep", "0"]);
    expect(s).toContainEqual(["-b", "sleep", "1"]);
  });
});

describe("tick", () => {
  const mac = (disabled: number, batt = "Now drawing from 'AC Power'\n") =>
    fakeRunner((cmd, args) => {
      if (cmd === "pmset" && args[1] === "batt") return ok(batt);
      if (cmd === "pmset" && args.length === 1) return ok(` SleepDisabled\t${disabled}\n`);
      return undefined;
    });

  it("calls pmset only when the wanted value differs", async () => {
    const r1 = mac(0);
    const t1 = await tick(makeCtx(root.dir(), r1));
    expect(t1).toEqual({ changed: true, disablesleep: 1 });
    expect(r1.lines()).toContain("pmset -a disablesleep 1");
    const r2 = mac(1);
    expect(await tick(makeCtx(root.dir(), r2))).toEqual({ changed: false, disablesleep: 1 });
    expect(r2.lines().some((l) => l.includes("disablesleep"))).toBe(false);
  });
});

describe("oasis power", () => {
  it("set without root saves the policy and prints the sudo command", async () => {
    const r = fakeRunner();
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io);
    expect(await runPower(ctx, ["set", "always"])).toBe(0);
    expect(readPolicy(ctx.paths)).toEqual(profilePolicy("always"));
    expect(io.out.join("\n")).toContain("sudo oasis power install");
    expect(r.lines().filter((l) => l.startsWith("pmset -a") || l.startsWith("pmset -c"))).toEqual([]);
  });

  it("rule edits one field and keeps the rest", async () => {
    const ctx = makeCtx(root.dir(), fakeRunner(), scriptedIo());
    await runPower(ctx, ["set", "server"]);
    expect(await runPower(ctx, ["rule", "battery", "lid-closed", "awake"])).toBe(0);
    expect(await runPower(ctx, ["rule", "battery", "floor", "35"])).toBe(0);
    expect(await runPower(ctx, ["rule", "power", "display", "3"])).toBe(0);
    const p = readPolicy(ctx.paths)!;
    expect(p.battery).toMatchObject({ lidOpen: "awake", lidClosed: "awake", floorPercent: 35 });
    expect(p.power.displaySleepMin).toBe(3);
    expect(await runPower(ctx, ["rule", "power", "floor", "5"])).toBe(1);
  });

  it("install needs root", async () => {
    const r = fakeRunner();
    const ctx = makeCtx(root.dir(), r, scriptedIo());
    expect(await runPower(ctx, ["install"])).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it("install as root applies settings and writes the LaunchDaemon plist", async () => {
    const r = fakeRunner((cmd, args) => {
      if (cmd === "pmset" && args[1] === "batt") return ok("Now drawing from 'AC Power'\n");
      if (cmd === "pmset" && args.length === 1) return ok(" SleepDisabled\t0\n");
      return undefined;
    });
    const ctx = makeCtx(root.dir(), r, scriptedIo(), { uid: 0 });
    await runPower(ctx, ["set", "server"]);
    const plist = join(ctx.paths.launchDaemons, "dev.oasis.power.plist");
    expect(existsSync(plist)).toBe(true);
    const text = readFileSync(plist, "utf8");
    expect(text).toContain("<key>StartInterval</key>");
    expect(text).toContain("<string>tick</string>");
    expect(r.lines()).toContain("pmset -a autorestart 1");
    expect(r.lines()).toContain(`launchctl bootstrap system ${plist}`);
    await runPower(ctx, ["uninstall"]);
    expect(existsSync(plist)).toBe(false);
    expect(r.lines()).toContain("pmset -a disablesleep 0");
  });

  it("a damaged policy file is an error, not a guess", () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    mkdirSync(ctx.paths.root, { recursive: true });
    writeFileSync(ctx.paths.powerFile, '{"power": 1}');
    expect(() => readPolicy(ctx.paths)).toThrow(/not a valid power policy/);
    expect(bad().code).toBe(1);
  });
});
