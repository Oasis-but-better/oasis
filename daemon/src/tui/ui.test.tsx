import { Text } from "ink";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import type { CliContext } from "../cli/context.ts";
import type { Ack, Commander } from "./client.ts";
import { LeadSetup } from "./LeadSetup.tsx";
import type { LeadChoice } from "./leadChoice.ts";
import type { Registry } from "./registry.ts";
import { ServicesContext, type Services } from "./services.ts";
import { Pick, TextField, TypingContext } from "./ui.tsx";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const ENTER = "\r";
const DOWN = "\u001B[B";

async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 100 && !cond(); i++) await wait(20);
  if (!cond()) throw new Error(`timeout: ${what}`);
}

const SECRET = "sk-topsecret-9f3a";

const registry: Registry = {
  getProviders: () => [
    { id: "deepseek", name: "DeepSeek", auth: { apiKey: { name: "key", login: () => 0 } } },
    { id: "groq", name: "Groq", auth: { apiKey: { name: "key", login: () => 0 } } },
  ],
  getModels: (p) =>
    p === "deepseek"
      ? [
          { id: "deepseek-v4-pro", name: "V4 Pro", contextWindow: 1_000_000, maxTokens: 384_000, cost: { input: 1.32, output: 3.96, cacheRead: 0.044 } },
          { id: "deepseek-flash", name: "V4 Flash", contextWindow: 1_000_000, maxTokens: 384_000, cost: { input: 0.3, output: 1.2, cacheRead: 0.006 } },
        ]
      : [{ id: "llama", name: "Llama", contextWindow: 128_000, maxTokens: 8000, cost: { input: 0.1, output: 0.2, cacheRead: 0 } }],
};

function services(fetchFn: typeof fetch): Services {
  return {
    ctx: { clock: { now: () => new Date("2026-11-21T10:00:00Z") } } as unknown as CliContext,
    models: { ...registry, login: async () => ({ type: "oauth", access: "", refresh: "", expires: 0 }), getAuth: async () => undefined, logout: async () => {} },
    keys: { has: async () => false },
    fetch: fetchFn,
    openUrl: () => {},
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
    const { stdin, frames, lastFrame } = render(wrap(services(fetch), <TextField label="API key:" hidden onSubmit={(v) => (got = v)} />));
    stdin.write(SECRET);
    await wait();
    expect(lastFrame()).toContain("•".repeat(SECRET.length));
    stdin.write(ENTER);
    await wait();
    expect(got).toBe(SECRET);
    expect(frames.some((f) => f.includes(SECRET))).toBe(false);
  });

  it("shows a plain value and handles backspace", async () => {
    const { stdin, lastFrame } = render(wrap(services(fetch), <TextField label="Name:" onSubmit={() => {}} />));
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
    const { stdin, lastFrame } = render(wrap(services(fetch), <Pick items={["alpha", "beta", "gamma"]} match={(s) => s} render={(s) => <Text>{s}</Text>} onSelect={(s) => (picked = s)} />));
    stdin.write("/");
    await wait();
    stdin.write("gam");
    await wait();
    expect(lastFrame()).toContain("(1/3)");
    expect(lastFrame()).not.toContain("beta");
    stdin.write(ENTER); // end filtering
    await wait();
    stdin.write(ENTER); // select
    await wait();
    expect(picked).toBe("gamma");
  });
});

describe("lead setup flow", () => {
  it("provider, model, hidden key, live check, compaction default, save; the key is never drawn", async () => {
    const calls: { cmd: string; args: unknown }[] = [];
    const commander: Commander = {
      command: async (cmd, args): Promise<Ack> => (calls.push({ cmd, args }), { ok: true }),
    };
    let fetched = 0;
    const fetchFn = (async (url: string, init: RequestInit) => {
      fetched++;
      expect(url).toBe("https://api.deepseek.com/user/balance");
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "4.20", granted_balance: "0", topped_up_balance: "4.20" }] }));
    }) as unknown as typeof fetch;
    let done: LeadChoice | undefined;
    const { stdin, frames, lastFrame } = render(wrap(services(fetchFn), <LeadSetup client={commander} onDone={(c) => (done = c)} onCancel={() => {}} />));

    // providers: sorted by name, filter works, DeepSeek is first
    expect(lastFrame()).toContain("DeepSeek");
    expect(lastFrame()).toContain("key");
    stdin.write(ENTER);
    await until(() => lastFrame()!.includes("Lead agent: model"), "model table");
    expect(lastFrame()).toContain("1M");
    expect(lastFrame()).toContain("(default)");
    stdin.write(ENTER); // the default model is under the cursor
    await until(() => lastFrame()!.includes("API key:"), "key prompt");
    stdin.write(SECRET);
    await wait();
    expect(lastFrame()).not.toContain(SECRET);
    stdin.write(ENTER);
    await until(() => lastFrame()!.includes("balance 4.2 USD"), "live check");
    expect(fetched).toBe(1);
    stdin.write(ENTER); // Continue
    await until(() => lastFrame()!.includes("Compaction limit"), "limit step");
    expect(lastFrame()).toContain("800000"); // default 80% of 1M
    stdin.write(ENTER);
    await until(() => done !== undefined, "save");

    expect(done).toEqual({ provider: "deepseek", model: "deepseek-flash", contextLimit: 800_000 });
    expect(calls.map((c) => c.cmd)).toEqual(["apikey.set", "settings.update"]);
    expect(calls[1]!.args).toEqual({ agent_provider: "deepseek", agent_model: "deepseek-flash", context_limit: 800_000 });
    expect(frames.some((f) => f.includes(SECRET))).toBe(false);
  });

  it("an empty key with nothing stored does not continue", async () => {
    const commander: Commander = { command: async () => ({ ok: true }) };
    const { stdin, lastFrame } = render(wrap(services(fetch), <LeadSetup client={commander} onDone={() => {}} onCancel={() => {}} />));
    stdin.write(DOWN); // Groq
    await wait();
    stdin.write(ENTER);
    await until(() => lastFrame()!.includes("Lead agent: model"), "models");
    stdin.write(ENTER);
    await until(() => lastFrame()!.includes("API key:"), "key");
    stdin.write(ENTER); // empty and nothing stored: stays
    await wait();
    expect(lastFrame()).toContain("API key:");
  });
});
