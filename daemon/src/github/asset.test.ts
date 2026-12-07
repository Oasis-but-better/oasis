import { describe, expect, it } from "vitest";
import { fakeRunner, bad, ok } from "../cli/testkit.ts";
import { parseCommandFrame } from "../contract/index.ts";
import { ASSET_MAX_BYTES, AssetReader, imageMime, isAllowedHost, planAsset } from "./asset.ts";
import type { Fetch } from "./asset.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const TOKEN = "gho_secret_token_value";

describe("planAsset", () => {
  it("maps blob ?raw=true URLs to contents reads, trying each ref split", () => {
    expect(planAsset("https://github.com/o/r/blob/main/docs/a.png?raw=true")).toEqual({
      kind: "contents", repo: "o/r",
      candidates: [{ ref: "main", path: "docs/a.png" }, { ref: "main/docs", path: "a.png" }],
    });
    const p = planAsset("https://github.com/o/r/blob/evidence/three-lanes/ios/x.png?raw=true");
    expect(p.kind === "contents" && p.candidates[1]).toEqual({ ref: "evidence/three-lanes", path: "ios/x.png" });
  });
  it("maps raw.githubusercontent.com and drops its query", () => {
    expect(planAsset("https://raw.githubusercontent.com/o/r/main/a.png?token=abc")).toEqual({
      kind: "contents", repo: "o/r", candidates: [{ ref: "main", path: "a.png" }],
    });
  });
  it("fetches attachments with the token, other GitHub image hosts without", () => {
    expect(planAsset("https://github.com/user-attachments/assets/1234-abcd")).toEqual({ kind: "fetch", url: "https://github.com/user-attachments/assets/1234-abcd", auth: true });
    expect(planAsset("https://private-user-images.githubusercontent.com/1/x.png?jwt=j")).toMatchObject({ kind: "fetch", auth: true });
    expect(planAsset("https://avatars.githubusercontent.com/u/1")).toMatchObject({ kind: "fetch", auth: false });
  });
  it("allows only https GitHub hosts", () => {
    expect(isAllowedHost("github.com")).toBe(true);
    expect(isAllowedHost("camo.githubusercontent.com")).toBe(true);
    expect(isAllowedHost("evilgithubusercontent.com")).toBe(false);
    expect(isAllowedHost("github.com.evil.io")).toBe(false);
    expect(() => planAsset("https://example.com/a.png")).toThrow(/host not allowed/);
    expect(() => planAsset("http://github.com/o/r/blob/main/a.png")).toThrow(/https/);
    expect(() => planAsset("not a url")).toThrow();
  });
  it("refuses an explicit port", () => {
    expect(() => planAsset("https://github.com:444/o/r/blob/main/a.png")).toThrow(/port/);
    expect(() => planAsset("https://raw.githubusercontent.com:8443/o/r/main/a.png")).toThrow(/port/);
  });
});

describe("imageMime", () => {
  it("sniffs common types and refuses SVG and text", () => {
    expect(imageMime(PNG)).toBe("image/png");
    expect(imageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(imageMime(Buffer.from("GIF89a..."))).toBe("image/gif");
    expect(imageMime(Buffer.from("<svg/>"), "image/svg+xml")).toBeUndefined();
    expect(imageMime(Buffer.from("hello"), "text/plain")).toBeUndefined();
  });
});

describe("AssetReader", () => {
  it("reads a repo file through gh api with the raw media type, past a 404 split", async () => {
    const runner = fakeRunner((cmd, args, opts) => {
      if (cmd !== "gh") return undefined;
      expect(opts.binary).toBe(true);
      expect(opts.maxBytes).toBe(ASSET_MAX_BYTES);
      if (String(args[3]).includes("?ref=evidence%2Fthree-lanes")) return ok(PNG.toString("base64"));
      return bad("gh: Not Found (HTTP 404)");
    });
    const a = await new AssetReader({ runner }).read("https://github.com/o/r/blob/evidence/three-lanes/ios/x.png?raw=true");
    expect(a).toEqual({ url: "https://github.com/o/r/blob/evidence/three-lanes/ios/x.png?raw=true", mime: "image/png", size: PNG.length, data: PNG.toString("base64") });
    expect(runner.lines()).toEqual([
      "gh api -H Accept: application/vnd.github.raw repos/o/r/contents/three-lanes/ios/x.png?ref=evidence",
      "gh api -H Accept: application/vnd.github.raw repos/o/r/contents/ios/x.png?ref=evidence%2Fthree-lanes",
    ]);
  });

  it("refuses encoded slashes, backslashes and dot segments in the path", async () => {
    const runner = fakeRunner(() => ok(PNG.toString("base64")));
    const r = new AssetReader({ runner });
    for (const p of ["a%2Fb.png", "a%5Cb.png", "..%2Fx.png", "%2e%2e%2Fx.png"]) {
      await expect(r.read(`https://github.com/o/r/blob/main/${p}`)).rejects.toThrow(/bad path/);
    }
    expect(runner.lines()).toEqual([]);
  });

  it("refuses an image over the cap", async () => {
    const runner = fakeRunner(() => bad("output too large"));
    await expect(new AssetReader({ runner }).read("https://raw.githubusercontent.com/o/r/main/big.png")).rejects.toThrow("image over 10 MB");
    const big: Fetch = async () => new Response("x", { status: 200, headers: { "content-length": String(ASSET_MAX_BYTES + 1) } });
    await expect(new AssetReader({ runner: fakeRunner(), fetch: big }).read("https://avatars.githubusercontent.com/u/1")).rejects.toThrow("image over 10 MB");
  });

  it("refuses a body that streams past the cap without a length", async () => {
    const huge = new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 11; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); },
    });
    const f: Fetch = async () => new Response(huge, { status: 200 });
    await expect(new AssetReader({ runner: fakeRunner(), fetch: f }).read("https://avatars.githubusercontent.com/u/1")).rejects.toThrow("image over 10 MB");
  });

  it("fetches an attachment with the gh token, follows the redirect, and never returns the token", async () => {
    const runner = fakeRunner((cmd, args) => (cmd === "gh" && args[0] === "auth" ? ok(TOKEN + "\n") : undefined));
    const seen: { url: string; auth?: string }[] = [];
    const f: Fetch = async (url, init) => {
      seen.push({ url, ...(init.headers.Authorization ? { auth: init.headers.Authorization } : {}) });
      if (url.startsWith("https://github.com/")) return new Response(null, { status: 302, headers: { location: "https://private-user-images.githubusercontent.com/1/x.png?jwt=j" } });
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    };
    const a = await new AssetReader({ runner, fetch: f }).read("https://github.com/user-attachments/assets/abc");
    expect(a.mime).toBe("image/png");
    expect(seen).toEqual([
      { url: "https://github.com/user-attachments/assets/abc", auth: `token ${TOKEN}` },
      { url: "https://private-user-images.githubusercontent.com/1/x.png?jwt=j", auth: `token ${TOKEN}` },
    ]);
    expect(JSON.stringify(a)).not.toContain(TOKEN);
  });

  it("refuses a redirect off GitHub and keeps the token out of errors", async () => {
    const runner = fakeRunner((cmd, args) => (cmd === "gh" && args[0] === "auth" ? ok(TOKEN) : undefined));
    const f: Fetch = async () => new Response(null, { status: 302, headers: { location: "https://evil.example/x.png" } });
    const err = await new AssetReader({ runner, fetch: f }).read("https://github.com/user-attachments/assets/abc").catch((e: Error) => e);
    expect(String(err)).toMatch(/host not allowed: evil.example/);
    expect(String(err)).not.toContain(TOKEN);
  });

  it("refuses something that is not an image", async () => {
    const f: Fetch = async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } });
    await expect(new AssetReader({ runner: fakeRunner(), fetch: f }).read("https://avatars.githubusercontent.com/u/1")).rejects.toThrow("not an image");
  });

  it("is a valid command with a url", () => {
    expect(parseCommandFrame({ type: "command", id: "c1", cmd: "gh.asset", args: { url: "https://github.com/a" } }).ok).toBe(true);
    expect(parseCommandFrame({ type: "command", id: "c2", cmd: "gh.asset", args: {} }).ok).toBe(false);
  });
});
