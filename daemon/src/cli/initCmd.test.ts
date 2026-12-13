import { describe, expect, it } from "vitest";
import { checkInitDeps } from "./initCmd.ts";
import { bad, fakeRunner, ok } from "./testkit.ts";

describe("oasis init dependency checks", () => {
  it("detects Seatbelt and Docker on macOS", async () => {
    const runner = fakeRunner((cmd) => {
      if (cmd === "sandbox-exec") return ok();
      if (cmd === "docker") return ok("Docker info");
      return ok("1.0.0");
    });
    const res = await checkInitDeps(runner, "darwin");
    expect(res.sandbox.ok).toBe(true);
    expect(res.docker.ok).toBe(true);
  });

  it("reports missing sandbox-exec and stopped Docker with hints", async () => {
    const runner = fakeRunner((cmd) => {
      if (cmd === "sandbox-exec") return bad("denied", 1);
      if (cmd === "docker") return { code: 1, stdout: "", stderr: "Cannot connect", notFound: false };
      return ok("1.0.0");
    });
    const res = await checkInitDeps(runner, "darwin");
    expect(res.sandbox.ok).toBe(false);
    expect(res.sandbox.fixHint).toContain("--sandbox docker");
    expect(res.docker.ok).toBe(false);
    expect(res.docker.detail).toBe("daemon stopped");
  });
});
