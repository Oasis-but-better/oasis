import { afterEach, describe, expect, it } from "vitest";

import { planSearxng, searxngSettings } from "./searxng.ts";
import { kit, type Kit } from "./testkit.ts";
import { assertPublicUrl, createWebFetchTool, pinnedLookup, createWebSearchTool, htmlToMarkdown, isPrivateAddress, readablePage, type Fetch } from "./web.ts";

let k: Kit;
afterEach(() => k?.close());

const html = (body: string, title = "Doc") => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

const ARTICLE = html(`
  <nav><a href="/home">Home</a> <a href="/about">About</a></nav>
  <article>
    <h1>How caching works</h1>
    <p>Caches store <strong>recent</strong> results so the <a href="https://example.com/more">next request</a> is fast. ${"A longer sentence about caching behaviour. ".repeat(12)}</p>
    <h2>Steps</h2>
    <ul><li>Check the cache</li><li>Fall back to the source</li></ul>
    <pre>const x = cache.get(k);</pre>
    <p>${"More explanation of eviction and invalidation policies. ".repeat(10)}</p>
  </article>
  <footer>Copyright junk</footer>`, "Caching 101");

function fetcher(routes: Record<string, () => Response>, seen: string[] = []): Fetch {
  return async (url) => {
    seen.push(url);
    const make = routes[url];
    if (!make) throw new Error(`no route ${url}`);
    return make();
  };
}

const pub = async () => ["93.184.216.34"];

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1", "127.1.2.3", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "ff02::1", "[::1]", "not-an-ip",
  ])("%s is private", (a) => expect(isPrivateAddress(a)).toBe(true));
  it.each(["8.8.8.8", "93.184.216.34", "172.32.0.1", "172.15.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("%s is public", (a) => expect(isPrivateAddress(a)).toBe(false));
});

describe("assertPublicUrl", () => {
  const g = { resolve: pub };
  it.each([
    "http://localhost/x", "http://foo.localhost/", "http://127.0.0.1/", "http://[::1]/", "http://10.1.2.3/", "http://169.254.169.254/latest/meta-data",
    "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://printer.local/", "http://db.internal/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0:8888/",
  ])("blocks %s", async (u) => {
    await expect(assertPublicUrl(new URL(u), g)).rejects.toThrow(/blocked/);
  });

  it("blocks a public-looking name that resolves private (DNS rebinding)", async () => {
    await expect(assertPublicUrl(new URL("http://evil.example/"), { resolve: async () => ["93.184.216.34", "127.0.0.1"] })).rejects.toThrow(/private/);
  });

  it("allows public hosts and the SearXNG origin only", async () => {
    await expect(assertPublicUrl(new URL("https://example.com/a"), g)).resolves.toEqual(["93.184.216.34"]);
    await expect(assertPublicUrl(new URL("http://127.0.0.1:8888/search?q=x"), { ...g, allowOrigin: "http://127.0.0.1:8888" })).resolves.toEqual([]);
    await expect(assertPublicUrl(new URL("http://127.0.0.1:9999/"), { ...g, allowOrigin: "http://127.0.0.1:8888" })).rejects.toThrow(/blocked/);
  });
});

describe("readablePage", () => {
  it("extracts the article as Markdown and drops nav and footer", () => {
    const p = readablePage(ARTICLE, "https://example.com/post");
    expect(p.title).toBeTruthy();
    expect(p.thin).toBe(false);
    expect(p.markdown).toContain("## How caching works");
    expect(p.markdown).toContain("**recent**");
    expect(p.markdown).toContain("[next request](https://example.com/more)");
    expect(p.markdown).toContain("- Check the cache");
    expect(p.markdown).toContain("```\nconst x = cache.get(k);\n```");
    expect(p.markdown).not.toContain("Copyright junk");
  });

  it("flags a script-only page as thin", () => {
    const p = readablePage(html(`<div id="root"></div><script>render()</script>`), "https://example.com/");
    expect(p.thin).toBe(true);
  });

  it("htmlToMarkdown handles nested lists, tables and drops scripts", async () => {
    const { parseHTML } = await import("linkedom");
    const { document } = parseHTML(html(`<ol><li>a<ul><li>b</li></ul></li></ol><table><tr><th>H</th><td>V</td></tr></table><script>x()</script>`));
    const md = htmlToMarkdown(document.body as never);
    expect(md).toContain("1. a\n  - b");
    expect(md).toContain("| H | V |");
    expect(md).not.toContain("x()");
  });
});

describe("web_fetch", () => {
  it("returns Markdown for an http(s) page and sends no cookies or secrets", async () => {
    k = kit();
    let init: RequestInit | undefined;
    const t = createWebFetchTool({
      resolve: pub,
      fetch: async (_u, i) => ((init = i), new Response(ARTICLE, { headers: { "content-type": "text/html; charset=utf-8" } })),
    });
    const r = await t.run({ url: "https://example.com/post" }, k.ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain("# Caching 101");
    expect(r.output).toContain("Source: https://example.com/post");
    expect(r.output).toContain("**recent**");
    expect(init?.redirect).toBe("manual");
    expect(JSON.stringify(init?.headers)).not.toMatch(/cookie|authorization/i);
  });

  it("refuses non-http schemes, credentials and private targets without fetching", async () => {
    k = kit();
    const seen: string[] = [];
    const t = createWebFetchTool({ resolve: pub, fetch: fetcher({}, seen) });
    for (const url of [
      "file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)", "data:text/html,hi", "chrome://settings", "about:blank",
      "http://user:pw@example.com/", "http://localhost:3000/", "http://127.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://10.0.0.1/", "not a url", "",
    ]) {
      const r = await t.run({ url }, k.ctx());
      expect(r.ok, url).toBe(false);
    }
    expect(seen).toEqual([]);
  });

  it("checks every redirect hop, and blocks a redirect to a private address", async () => {
    k = kit();
    const seen: string[] = [];
    const t = createWebFetchTool({
      resolve: pub,
      fetch: fetcher({
        "https://example.com/a": () => new Response(null, { status: 302, headers: { location: "https://example.com/b" } }),
        "https://example.com/b": () => new Response(ARTICLE, { headers: { "content-type": "text/html" } }),
        "https://example.com/evil": () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }),
        "https://example.com/loop": () => new Response(null, { status: 302, headers: { location: "https://example.com/loop" } }),
        "https://example.com/file": () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }),
      }, seen),
    });
    expect((await t.run({ url: "https://example.com/a" }, k.ctx())).ok).toBe(true);
    const evil = await t.run({ url: "https://example.com/evil" }, k.ctx());
    expect(evil.ok).toBe(false);
    expect(evil.preview).toMatch(/blocked/);
    expect(seen).not.toContain("http://169.254.169.254/latest");
    expect((await t.run({ url: "https://example.com/loop" }, k.ctx())).preview).toMatch(/too many redirects/);
    expect((await t.run({ url: "https://example.com/file" }, k.ctx())).ok).toBe(false);
  });

  it("caps the body, rejects non-text types, and reports HTTP errors", async () => {
    k = kit();
    const big = "x".repeat(3_000_000);
    const t = createWebFetchTool({
      resolve: pub,
      fetch: fetcher({
        "https://example.com/big": () => new Response(html(`<article><p>${big}</p></article>`), { headers: { "content-type": "text/html" } }),
        "https://example.com/bin": () => new Response("PK", { headers: { "content-type": "application/zip" } }),
        "https://example.com/404": () => new Response("no", { status: 404 }),
        "https://example.com/huge": () => new Response("x", { headers: { "content-type": "text/html", "content-length": "99999999" } }),
        "https://example.com/js": () => new Response(html(`<div id=app></div><script>1</script>`), { headers: { "content-type": "text/html" } }),
        "https://example.com/api": () => new Response(`{"a":1}`, { headers: { "content-type": "application/json" } }),
      }),
    });
    const bigR = await t.run({ url: "https://example.com/big" }, k.ctx());
    expect(bigR.ok).toBe(true);
    expect((bigR.output ?? "").length).toBeLessThan(70_000);
    expect(bigR.output).toContain("[page cut at 2 MB]");
    expect((await t.run({ url: "https://example.com/bin" }, k.ctx())).preview).toMatch(/not a text page/);
    expect((await t.run({ url: "https://example.com/404" }, k.ctx())).preview).toMatch(/HTTP 404/);
    expect((await t.run({ url: "https://example.com/huge" }, k.ctx())).preview).toMatch(/too large/);
    expect((await t.run({ url: "https://example.com/js" }, k.ctx())).output).toContain("browser_navigate");
    expect((await t.run({ url: "https://example.com/api" }, k.ctx())).output).toBe(`{"a":1}`);
  });

  it("pins each hop to the vetted IP even if DNS answers differently the second time", async () => {
    k = kit();
    const answers = new Map<string, string[]>([["rebind.example", ["93.184.216.34", "127.0.0.1"]]]);
    const resolved: string[] = [];
    // Public on the first lookup, loopback on every later one: the classic rebinding trick.
    const flip = new Map<string, number>();
    const resolve = async (host: string) => {
      resolved.push(host);
      const n = flip.get(host) ?? 0;
      flip.set(host, n + 1);
      return n === 0 ? ["93.184.216.34"] : (answers.get(host) ?? ["127.0.0.1"]).slice(1);
    };
    const pinned: string[] = [];
    const dispatchers: unknown[] = [];
    const t = createWebFetchTool({
      resolve,
      pin: (addr) => (pinned.push(addr), { pinnedTo: addr }),
      fetch: async (u, init) => {
        dispatchers.push((init as { dispatcher?: unknown } | undefined)?.dispatcher);
        if (u === "https://rebind.example/a") return new Response(null, { status: 302, headers: { location: "https://rebind.example/b" } });
        return new Response(ARTICLE, { headers: { "content-type": "text/html" } });
      },
    });
    // Hop 1 resolves public and connects to 93.184.216.34. Hop 2 asks DNS again, gets 127.0.0.1, and is blocked.
    const r = await t.run({ url: "https://rebind.example/a" }, k.ctx());
    expect(pinned).toEqual(["93.184.216.34"]);
    expect(dispatchers).toEqual([{ pinnedTo: "93.184.216.34" }]);
    expect(r.ok).toBe(false);
    expect(r.preview).toMatch(/private/);
  });

  it("pins a public hop: the fetch carries a dispatcher bound to the vetted address", async () => {
    k = kit();
    const seen: unknown[] = [];
    const t = createWebFetchTool({
      resolve: async () => ["93.184.216.34"],
      pin: (addr) => ({ pinnedTo: addr }),
      fetch: async (_u, init) => (seen.push((init as { dispatcher?: unknown }).dispatcher), new Response(ARTICLE, { headers: { "content-type": "text/html" } })),
    });
    expect((await t.run({ url: "https://example.com/" }, k.ctx())).ok).toBe(true);
    expect(seen).toEqual([{ pinnedTo: "93.184.216.34" }]);
  });

  it("pinnedLookup answers only the vetted address, whatever name is asked", () => {
    const lk = pinnedLookup("93.184.216.34");
    let got: unknown;
    lk("anything.example", { all: true }, (_e, a) => (got = a));
    expect(got).toEqual([{ address: "93.184.216.34", family: 4 }]);
    let single: unknown[] = [];
    lk("anything.example", {}, (_e, a, f) => (single = [a, f]));
    expect(single).toEqual(["93.184.216.34", 4]);
    let v6: unknown;
    pinnedLookup("2606:4700:4700::1111")("x", { all: true }, (_e, a) => (v6 = a));
    expect(v6).toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);
  });

  it("may reach the SearXNG origin but no other local address", async () => {
    k = kit();
    const t = createWebFetchTool({
      resolve: pub, searxngUrl: "http://127.0.0.1:8888",
      fetch: fetcher({ "http://127.0.0.1:8888/x": () => new Response("hi", { headers: { "content-type": "text/plain" } }) }),
    });
    expect((await t.run({ url: "http://127.0.0.1:8888/x" }, k.ctx())).ok).toBe(true);
    expect((await t.run({ url: "http://127.0.0.1:8889/x" }, k.ctx())).ok).toBe(false);
  });
});

describe("web_search", () => {
  const body = { results: [
    { title: "One", url: "https://one.example/", content: "first  snippet\nwith newline" },
    { title: "Two", url: "https://two.example/", content: "" },
    { title: "No url" },
  ] };

  it("queries the configured SearXNG URL with format=json and formats results", async () => {
    k = kit();
    const seen: string[] = [];
    const t = createWebSearchTool({ searxngUrl: "http://127.0.0.1:9999/", fetch: async (u) => (seen.push(u), new Response(JSON.stringify(body))) });
    const r = await t.run({ query: "hello world", limit: 5 }, k.ctx());
    expect(seen).toEqual(["http://127.0.0.1:9999/search?q=hello+world&format=json"]);
    expect(r.ok).toBe(true);
    expect(r.preview).toBe('2 results for "hello world"');
    expect(r.output).toBe("1. One\n   https://one.example/\n   first snippet with newline\n2. Two\n   https://two.example/\n   ");
  });

  it("respects the limit and handles empty results", async () => {
    k = kit();
    const t = createWebSearchTool({ fetch: async () => new Response(JSON.stringify(body)) });
    expect((await t.run({ query: "x", limit: 1 }, k.ctx())).output).not.toContain("Two");
    const none = createWebSearchTool({ fetch: async () => new Response(JSON.stringify({ results: [] })) });
    expect((await none.run({ query: "x" }, k.ctx())).output).toBe("No results");
  });

  it("explains an unreachable or misconfigured SearXNG", async () => {
    k = kit();
    const down = createWebSearchTool({ fetch: async () => { throw new Error("ECONNREFUSED"); } });
    expect((await down.run({ query: "x" }, k.ctx())).preview).toMatch(/not reachable.*oasis setup/);
    const forbidden = createWebSearchTool({ fetch: async () => new Response("no", { status: 403 }) });
    expect((await forbidden.run({ query: "x" }, k.ctx())).preview).toMatch(/403.*json format/);
    const junk = createWebSearchTool({ fetch: async () => new Response("<html>") });
    expect((await junk.run({ query: "x" }, k.ctx())).ok).toBe(false);
    expect((await down.run({ query: "" }, k.ctx())).ok).toBe(false);
    expect((await down.run({ query: "x", limit: 99 }, k.ctx())).ok).toBe(false);
  });
});

describe("searxng setup plan", () => {
  it("prefers docker and binds loopback only", () => {
    const p = planSearxng({ oasisHome: "/home/u/.oasis", hasDocker: true, secretKey: "abc" });
    expect(p.mode).toBe("docker");
    expect(p.start.cmd).toBe("docker");
    expect(p.start.args).toContain("127.0.0.1:8888:8888");
    expect(p.start.args).toContain("/home/u/.oasis/searxng:/etc/searxng");
    expect(p.steps.at(-1)).toBe(p.start);
    expect(p.settingsPath).toBe("/home/u/.oasis/searxng/settings.yml");
    expect(p.url).toBe("http://127.0.0.1:8888");
  });

  it("falls back to a python venv under the oasis home", () => {
    const p = planSearxng({ oasisHome: "/home/u/.oasis", hasDocker: false, secretKey: "abc", port: 9000 });
    expect(p.mode).toBe("venv");
    expect(p.steps.map((s) => s.cmd)).toEqual(["git", "python3", "/home/u/.oasis/searxng/venv/bin/python", "/home/u/.oasis/searxng/venv/bin/python", "/home/u/.oasis/searxng/venv/bin/python"]);
    expect(p.start.env).toEqual({ SEARXNG_SETTINGS_PATH: "/home/u/.oasis/searxng/settings.yml" });
    expect(p.settings).toContain("port: 9000");
    expect(p.url).toBe("http://127.0.0.1:9000");
  });

  it("settings enable json and bind loopback", () => {
    const s = searxngSettings("k");
    expect(s).toContain('bind_address: "127.0.0.1"');
    expect(s).toContain("- json");
    expect(s).toContain('secret_key: "k"');
  });
});
