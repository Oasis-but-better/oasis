import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { CliContext } from "../cli/context.ts";
import { tokenFile, writeToken } from "./localPair.ts";
import { signIn, type AuthModels } from "./signin.ts";

describe("OAuth sign-in", () => {
  const cred = { type: "oauth" as const, access: "a", refresh: "r", expires: 1 };

  it("forwards prompts to the UI and opens the sign-in URL in the browser", async () => {
    const opened: string[] = [];
    const seen: string[] = [];
    const models: AuthModels = {
      async login(_id, _type, i: AuthInteraction) {
        i.notify({ type: "auth_url", url: "https://auth.example.com/authorize?x=1" });
        i.notify({ type: "progress", message: "waiting" });
        expect(await i.prompt({ type: "manual_code", message: "paste the code" })).toBe("the-code");
        return cred;
      },
      getAuth: async () => ({ auth: {} }),
    };
    await signIn(
      models, "openai-codex",
      { prompt: async (p) => (seen.push(p.message), "the-code"), notify: (e) => seen.push(e.type) },
      { openUrl: (u) => opened.push(u) },
    );
    expect(opened).toEqual(["https://auth.example.com/authorize?x=1"]);
    expect(seen).toEqual(["auth_url", "progress", "paste the code"]);
  });

  it("opens the verification page of a device-code flow", async () => {
    const opened: string[] = [];
    const models: AuthModels = {
      async login(_id, _type, i) {
        i.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.com/device" });
        return cred;
      },
      getAuth: async () => ({ auth: {} }),
    };
    await signIn(models, "github-copilot", { prompt: async () => "", notify: () => {} }, { openUrl: (u) => opened.push(u) });
    expect(opened).toEqual(["https://example.com/device"]);
  });

  it("reports a failed flow and a login that left no usable token", async () => {
    const ui = { prompt: async () => "", notify: () => {} };
    const failing: AuthModels = { login: async () => { throw new Error("user closed the browser"); }, getAuth: async () => undefined };
    await expect(signIn(failing, "p", ui, { openUrl: () => {} })).rejects.toThrow(/sign-in failed: user closed the browser/);
    const empty: AuthModels = { login: async () => cred, getAuth: async () => undefined };
    await expect(signIn(empty, "p", ui, { openUrl: () => {} })).rejects.toThrow(/no usable token/);
  });
});

describe("terminal pairing token", () => {
  it("is written with mode 0600, also when the file already existed", () => {
    const root = mkdtempSync(join(tmpdir(), "oasis-tui-"));
    const ctx = { paths: { root } } as unknown as CliContext;
    writeToken(ctx, "tok-1");
    expect(statSync(tokenFile(ctx)).mode & 0o777).toBe(0o600);
    writeToken(ctx, "tok-2");
    expect(statSync(tokenFile(ctx)).mode & 0o777).toBe(0o600);
  });
});
