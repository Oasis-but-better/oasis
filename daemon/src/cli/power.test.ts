import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { mkdirOwned } from "./launchd.ts";
import { decide, decideBatterySleep, installTickScript, parseState, profilePolicy, readPolicy, renderTickScript, runPower, staticSettings, tick, writePolicy } from "./power.ts";
import type { PowerPolicy, PowerState } from "./power.ts";
import { bad, fakeRunner, makeCtx, ok, scriptedIo, tmpRoot } from "./testkit.ts";

const root = tmpRoot();
const laptop = (o: Partial<PowerState> = {}): PowerState => ({ kind: "laptop", source: "power", lidClosed: false, batteryPercent: 80, ...o });
const desktop: PowerState = { kind: "desktop", source: "power", lidClosed: false, batteryPercent: null };

const closed = { lidClosed: true };
const always = profilePolicy("always");
const cases: [string, PowerState, PowerPolicy, 0 | 1][] = (() => {
  const server = profilePolicy("server");
  const always = profilePolicy("always");
  return [
    ["server laptop on power, lid open: static sleep 0, no disablesleep", laptop(), server, 0],
    ["server laptop on power, lid closed", laptop(closed), server, 1],
    ["server laptop on battery, lid open", laptop({ source: "battery" }), server, 0],
    ["server laptop on battery, lid closed", laptop({ source: "battery", ...closed }), server, 0],
    ["server laptop on battery below floor, lid open", laptop({ source: "battery", batteryPercent: 19 }), server, 0],
    ["laptop profile on power", laptop(), profilePolicy("laptop"), 0],
    ["laptop profile lid closed", laptop(closed), profilePolicy("laptop"), 0],
    ["always on battery, lid closed", laptop({ source: "battery", ...closed }), always, 1],
    ["always on battery below floor, lid closed", laptop({ source: "battery", ...closed, batteryPercent: 19 }), always, 0],
    ["always on battery at floor, lid closed", laptop({ source: "battery", ...closed, batteryPercent: 20 }), always, 1],
    ["always on battery, lid open", laptop({ source: "battery" }), always, 0],
    ["always on power ignores floor", laptop({ ...closed, batteryPercent: 5 }), always, 1],
    ["desktop, server", desktop, server, 0],
    ["desktop ignores a lid", { ...desktop, ...closed }, server, 0],
    ["desktop, laptop profile", desktop, profilePolicy("laptop"), 0],
    ["unknown battery percent does not trip the floor", laptop({ source: "battery", ...closed, batteryPercent: null }), always, 1],
    ["lid-closed awake only (custom rule)", laptop(closed), { ...server, power: { ...server.power, lidOpen: "sleep" } }, 1],
  ];
})();

describe("decide", () => {
  it.each(cases)("%s", (_n, state, policy, want) => expect(decide(state, policy)).toEqual({ disablesleep: want }));
});

describe("decideBatterySleep (the floor applies to lid-open too)", () => {
  const server = profilePolicy("server"); // battery lid-open awake, floor 20
  it.each([
    ["on battery above the floor", laptop({ source: "battery", batteryPercent: 50 }), server, 0],
    ["at the floor", laptop({ source: "battery", batteryPercent: 20 }), server, 0],
    ["below the floor", laptop({ source: "battery", batteryPercent: 19 }), server, 1],
    ["unknown charge", laptop({ source: "battery", batteryPercent: null }), server, 0],
    ["rule is sleep", laptop({ source: "battery", batteryPercent: 90 }), profilePolicy("laptop"), 1],
    ["desktop", desktop, server, null],
  ] as [string, PowerState, PowerPolicy, 0 | 1 | null][])("%s", (_n, state, policy, want) => expect(decideBatterySleep(state, policy)).toBe(want));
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
  it("lid-open awake is a static sleep 0 on power and on battery", () => {
    const s = staticSettings(profilePolicy("server"), "laptop");
    expect(s).toContainEqual(["-c", "sleep", "0"]);
    expect(s).toContainEqual(["-b", "sleep", "0"]);
    const p = staticSettings({ ...profilePolicy("server"), battery: { ...profilePolicy("server").battery, lidOpen: "sleep" } }, "laptop");
    expect(p).toContainEqual(["-b", "sleep", "1"]);
  });
  it("laptop profile sets no awake settings", () => {
    const s = staticSettings(profilePolicy("laptop"), "laptop");
    expect(s).not.toContainEqual(["-a", "disksleep", "0"]);
    expect(s).toContainEqual(["-b", "sleep", "1"]);
  });
});

describe("tick", () => {
  const mac = (disabled: number, batt = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; charging; 1:00 remaining\n") =>
    fakeRunner((cmd, args) => {
      if (cmd === "pmset" && args[1] === "batt") return ok(batt);
      if (cmd === "ioreg") return ok('"AppleClamshellState" = Yes');
      if (cmd === "pmset" && args.length === 1) return ok(` SleepDisabled\t${disabled}\n`);
      return undefined;
    });

  it("calls pmset only when the wanted value differs", async () => {
    const r1 = mac(0);
    const c1 = makeCtx(root.dir(), r1);
    writePolicy(c1.paths, profilePolicy("server"));
    const t1 = await tick(c1);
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
    expect(text).toContain(`<string>${ctx.paths.powerTick}</string>`);
    expect(text).not.toContain("<string>tick</string>");
    expect(text).not.toContain(ctx.nodePath);
    expect(text).toContain(ctx.paths.powerLog);
    expect(ctx.paths.powerLog.startsWith(ctx.paths.logs)).toBe(false);
    expect(statSync(ctx.paths.powerTick).mode & 0o777).toBe(0o755);
    expect(readFileSync(ctx.paths.powerTick, "utf8")).toContain(`POLICY='${ctx.paths.powerFile}'`);
    expect(r.lines()).toContain("pmset -a autorestart 1");
    expect(r.lines()).toContain(`launchctl bootstrap system ${plist}`);
    await runPower(ctx, ["uninstall"]);
    expect(existsSync(plist)).toBe(false);
    expect(existsSync(ctx.paths.powerTick)).toBe(false);
    expect(r.lines()).toContain("pmset -a disablesleep 0");
  });

  it("install refuses a symlink at the script path and leaves its target alone", async () => {
    const ctx = makeCtx(root.dir(), fakeRunner(), scriptedIo(), { uid: 0 });
    const target = join(root.dir(), "elsewhere");
    writeFileSync(target, "keep");
    mkdirSync(dirname(ctx.paths.powerTick), { recursive: true });
    symlinkSync(target, ctx.paths.powerTick);
    expect(await runPower(ctx, ["install"])).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("under sudo the folders it creates belong to SUDO_UID:SUDO_GID", () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    const env = { ...ctx.env, SUDO_UID: String(process.getuid!()), SUDO_GID: String(process.getgid!()) };
    writePolicy(ctx.paths, profilePolicy("server"), env);
    const st = statSync(dirname(ctx.paths.powerFile));
    expect([st.uid, st.gid]).toEqual([process.getuid!(), process.getgid!()]);
    const dir = join(root.dir(), "a", "b");
    mkdirOwned(dir, env);
    expect(statSync(dir).uid).toBe(process.getuid!());
  });

  it.each([
    ["string number", (j: string) => j.replace('"displaySleepMin": 10', '"displaySleepMin": "10"')],
    ["float", (j: string) => j.replace('"floorPercent": 20', '"floorPercent": 5.0')],
    ["XML plist", () => '<?xml version="1.0"?><plist version="1.0"><dict/></plist>'],
  ])("readPolicy rejects %s like the script does", (_n, mutate) => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    mkdirSync(ctx.paths.root, { recursive: true });
    writeFileSync(ctx.paths.powerFile, mutate(JSON.stringify(profilePolicy("always"), null, 2)));
    expect(() => readPolicy(ctx.paths)).toThrow();
  });

  it("a damaged policy file is an error, not a guess", () => {
    const ctx = makeCtx(root.dir(), fakeRunner());
    mkdirSync(ctx.paths.root, { recursive: true });
    writeFileSync(ctx.paths.powerFile, '{"power": 1}');
    expect(() => readPolicy(ctx.paths)).toThrow(/not a valid power policy/);
    expect(bad().code).toBe(1);
  });
});

describe("the root tick script", () => {
  // Fakes stand in for pmset and ioreg; plutil is the real macOS one.
  const PLUTIL = "/usr/bin/plutil";
  const haveBash = existsSync("/bin/bash") && existsSync(PLUTIL);

  function run(state: PowerState, policy: PowerPolicy, disabled: 0 | 1, over: { policyText?: string; bsleep?: number | "match"; policyLink?: boolean } = {}): { calls: string[]; out: string } {
    const dir = join(root.dir(), `tick-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const batt = state.kind === "desktop"
      ? "Now drawing from 'AC Power'\n"
      : `Now drawing from '${state.source === "battery" ? "Battery Power" : "AC Power"}'\n -InternalBattery-0 (id=1)\t${state.batteryPercent ?? 50}%; discharging; 3:10 remaining present: true\n`;
    writeFileSync(join(dir, "batt.txt"), batt);
    // `match`: the battery sleep already has the wanted value, so only disablesleep can be called.
    const bsleep = over.bsleep === "match" || over.bsleep === undefined ? (decideBatterySleep(state, policy) ?? 1) : over.bsleep;
    writeFileSync(join(dir, "custom.txt"), `Battery Power:\n sleep\t${bsleep}\n displaysleep\t5\n disksleep\t10\nAC Power:\n sleep\t0\n displaysleep\t10\n`);
    writeFileSync(join(dir, "pmset"), `#!/bin/bash
case "$*" in
  "-g batt") cat "${dir}/batt.txt" ;;
  "-g custom") cat "${dir}/custom.txt" ;;
  "-g") printf ' SleepDisabled\t${disabled}\n' ;;
  *) echo "$*" >> "${dir}/calls" ;;
esac
`);
    writeFileSync(join(dir, "ioreg"), `#!/bin/bash\necho '    | "AppleClamshellState" = ${state.lidClosed ? "Yes" : "No"}'\n`);
    chmodSync(join(dir, "pmset"), 0o755);
    chmodSync(join(dir, "ioreg"), 0o755);
    const policyFile = join(dir, "power.json");
    if (over.policyLink) {
      writeFileSync(join(dir, "real.json"), JSON.stringify(policy));
      symlinkSync(join(dir, "real.json"), policyFile);
    } else writeFileSync(policyFile, over.policyText ?? JSON.stringify(policy));
    const script = join(dir, "tick");
    writeFileSync(script, renderTickScript({ pmset: join(dir, "pmset"), ioreg: join(dir, "ioreg"), plutil: PLUTIL, policyFile }), { mode: 0o755 });
    const out = execFileSync("/bin/bash", [script], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) } });
    return { calls: existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [], out };
  }

  it.runIf(haveBash).each(cases)("matches decide: %s", (_n, state, policy, want) => {
    // Current value is the opposite: the script must call pmset with the wanted value.
    expect(run(state, policy, want === 1 ? 0 : 1).calls).toEqual([`-a disablesleep ${want}`]);
    // Current value is already right: no call.
    expect(run(state, policy, want).calls).toEqual([]);
  });

  it.runIf(haveBash)("battery sleep: 0 at and above the floor, 1 below it, a call only on change", () => {
    const server = profilePolicy("server");
    const batt = (batteryPercent: number) => laptop({ source: "battery", batteryPercent });
    expect(run(batt(20), server, 0, { bsleep: 1 }).calls).toEqual(["-b sleep 0"]);
    expect(run(batt(80), server, 0, { bsleep: 1 }).calls).toEqual(["-b sleep 0"]);
    expect(run(batt(19), server, 0, { bsleep: 0 }).calls).toEqual(["-b sleep 1"]);
    expect(run(batt(80), server, 0, { bsleep: 0 }).calls).toEqual([]);
    expect(run(batt(19), server, 0, { bsleep: 1 }).calls).toEqual([]);
    expect(run(batt(80), profilePolicy("laptop"), 0, { bsleep: 0 }).calls).toEqual(["-b sleep 1"]);
    expect(run(desktop, server, 0).calls).toEqual([]);
  });

  const damaged: [string, string | undefined, { policyLink?: boolean }][] = [
    ["not JSON", "{oops", {}],
    ["missing keys", JSON.stringify({ power: { lidOpen: "awake" } }), {}],
    ["floor over 100", JSON.stringify({ ...profilePolicy("always"), battery: { ...profilePolicy("always").battery, floorPercent: 101 } }), {}],
    ["bad rule", JSON.stringify({ ...profilePolicy("always"), power: { ...profilePolicy("always").power, lidClosed: "maybe" } }), {}],
    ["display minutes out of range", JSON.stringify({ ...profilePolicy("always"), power: { ...profilePolicy("always").power, displaySleepMin: 601 } }), {}],
    ["a symlink, not a regular file", undefined, { policyLink: true }],
    ["string number", JSON.stringify(always).replace('"displaySleepMin":10', '"displaySleepMin":"10"'), {}],
    ["float number", JSON.stringify(always).replace('"floorPercent":20', '"floorPercent":5.0'), {}],
    ["XML plist", '<?xml version="1.0"?><plist version="1.0"><dict><key>power</key><dict/></dict></plist>', {}],
  ];
  it("the test policies really are damaged (sanity)", () => {
    for (const [, text] of damaged) if (text?.includes("displaySleepMin\":\"10") || text?.includes("5.0")) expect(text).toMatch(/"10"|5\.0/);
  });
  it.runIf(haveBash).each(damaged)("a damaged policy (%s) falls back to no awake and logs no raw values", (_n, policyText, o) => {
    const state = laptop({ lidClosed: true });
    const good = profilePolicy("always");
    const r = run(state, good, 1, { ...o, ...(policyText !== undefined ? { policyText } : {}), bsleep: 0 });
    expect(r.calls).toEqual(["-a disablesleep 0", "-b sleep 1"]);
    expect(r.out).toContain("damaged");
    expect(r.out).not.toMatch(/maybe|oops|101|601/);
  });

  it.runIf(haveBash)("reads the policy once into a temp copy and removes it", () => {
    const tmpdir = join(root.dir(), "tmpdir");
    mkdirSync(tmpdir);
    const text = renderTickScript({ pmset: "/usr/bin/pmset", ioreg: "/usr/sbin/ioreg", plutil: PLUTIL, policyFile: "/p/power.json" });
    expect(text).not.toMatch(/-extract[^\n]*"\$POLICY"/);
    expect(text.match(/"\$POLICY"/g)!.length).toBeLessThanOrEqual(5); // checks and the one copy, no plutil on it
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmpdir;
    try {
      run(laptop(closed), profilePolicy("always"), 0);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
    expect(readdirSync(tmpdir)).toEqual([]);
  });

  it("is quoted safely and uses only absolute built-ins", () => {
    const text = renderTickScript({ pmset: "/usr/bin/pmset", ioreg: "/usr/sbin/ioreg", plutil: "/usr/bin/plutil", policyFile: "/Users/o'brien/.oasis/power.json" });
    expect(text).toContain(`POLICY='/Users/o'\\''brien/.oasis/power.json'`);
    expect(text).not.toMatch(/\bnode\b/);
  });

  it("as root, refuses a folder that is not root-owned or that others can write to; accepts a closed root folder", () => {
    const file = join(root.dir(), "libexec", "tick");
    const chowned: string[] = [];
    const sys = (st: { uid: number; mode: number }) => ({ uid: 0, statDir: () => st, chown: (p: string) => void chowned.push(p) });
    expect(() => installTickScript(file, "x", sys({ uid: 501, mode: 0o755 }))).toThrow(/not root-owned/);
    expect(() => installTickScript(file, "x", sys({ uid: 0, mode: 0o777 }))).toThrow(/not root-owned/);
    expect(() => installTickScript(file, "x", sys({ uid: 0, mode: 0o775 }))).toThrow(/not root-owned/);
    expect(existsSync(file)).toBe(false);
    installTickScript(file, "x", sys({ uid: 0, mode: 0o755 }));
    expect(readFileSync(file, "utf8")).toBe("x");
    expect(chowned).toHaveLength(1);
  });

  it("as root, refuses when any ancestor is writable by others or not root-owned", () => {
    const file = join(root.dir(), "a", "b", "tick");
    const parent = join(root.dir(), "a");
    const sys = (bad: string, st: { uid: number; mode: number }) => ({
      uid: 0,
      statDir: (p: string) => (p === bad ? st : { uid: 0, mode: 0o755 }),
      chown: () => undefined,
    });
    expect(() => installTickScript(file, "x", sys(parent, { uid: 0, mode: 0o775 }))).toThrow(new RegExp(`${parent} is not root-owned`));
    expect(() => installTickScript(file, "x", sys(root.dir(), { uid: 501, mode: 0o755 }))).toThrow(/is not root-owned/);
    expect(() => installTickScript(file, "x", sys("/", { uid: 0, mode: 0o777 }))).toThrow(/\/ is not root-owned/);
    installTickScript(file, "x", sys("none", { uid: 0, mode: 0o755 }));
  });
});
