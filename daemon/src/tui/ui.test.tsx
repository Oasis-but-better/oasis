import { Text } from "ink";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { CliContext } from "../cli/context.ts";
import { ServicesContext, type Services } from "./services.ts";
import { Pick, TextField, TypingContext } from "./ui.tsx";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const ENTER = "\r";
const SECRET = "sk-topsecret-9f3a";

function services(): Services {
  return {
    ctx: { clock: { now: () => new Date("2026-11-21T10:00:00Z") } } as unknown as CliContext,
    connect: async () => { throw new Error("not used"); },
    exit: () => {},
  };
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
});
