import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BrowserTabs, createBrowserTools, defaultBrowserPaths, findChromeBinary, publicUrlGuard, type BrowserLauncher, type BrowserTab, type UrlGuard } from "./browser.ts";
import { kit, tmpDir, type Kit } from "./testkit.ts";

let k: Kit;
afterEach(() => k?.close());

interface FakeTab extends BrowserTab {
  allow: UrlGuard;
  /** URLs the fake page "requests" while navigating: a redirect, a subresource. */
  requests: string[];
  log: string[];
  page: string;
  closed: boolean;
}

function fakeLauncher() {
  const tabs: FakeTab[] = [];
  const launcher: BrowserLauncher = {
    async open(allow) {
      const t: FakeTab = {
        allow, requests: [],
        log: [], page: "- heading \"Hello\" [ref=e1]\n- button \"Go\" [ref=e2]", closed: false,
        async navigate(url) {
          t.log.push(`nav ${url}`);
          // Like the real launcher: each request goes through the guard first.
          for (const r of [url, ...t.requests]) await t.allow(r);
          return { url, title: "Fake page" };
        },
        async snapshot() {
          return t.page;
        },
        async click(ref) {
          t.log.push(`click ${ref}`);
        },
        async type(ref, text, submit) {
          if (ref === "pw") return { refused: "That field is a password field." };
          t.log.push(`type ${ref} ${text} ${submit}`);
          return {};
        },
        async screenshot() {
          return new Uint8Array([137, 80, 78, 71]);
        },
        async close() {
          t.closed = true;
        },
      };
      tabs.push(t);
      return t;
    },
  };
  return { launcher, tabs };
}

function tools(launcher: BrowserLauncher) {
  const bt = new BrowserTabs(launcher, publicUrlGuard(async () => ["93.184.216.34"]));
  const by = Object.fromEntries(createBrowserTools(bt).map((t) => [t.name, t]));
  return { bt, by };
}

describe("browser tools (fake launcher)", () => {
  it("navigates and returns the snapshot; click and type act by ref", async () => {
    k = kit();
    const f = fakeLauncher();
    const { by } = tools(f.launcher);
    const nav = await by.browser_navigate?.run({ url: "https://example.com/" }, k.ctx());
    expect(nav?.ok).toBe(true);
    expect(nav?.output).toContain('button "Go" [ref=e2]');
    expect(nav?.output).toContain("Title: Fake page");
    await by.browser_click?.run({ ref: "e2" }, k.ctx());
    await by.browser_type?.run({ ref: "e1", text: "hello", submit: true }, k.ctx());
    expect(f.tabs[0]?.log).toEqual(["nav https://example.com/", "click e2", "type e1 hello true"]);
  });

  it("blocks loopback, private, link-local, LAN and metadata targets before the browser is used", async () => {
    k = kit();
    const f = fakeLauncher();
    const { by } = tools(f.launcher);
    for (const url of [
      "http://localhost:3000/", "http://127.0.0.1/", "http://[::1]/", "http://10.0.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data",
      "http://printer.local/", "http://2130706433/", "http://0.0.0.0/",
    ]) {
      const r = await by.browser_navigate?.run({ url }, k.ctx());
      expect(r?.ok, url).toBe(false);
      expect(r?.preview, url).toMatch(/blocked/);
    }
    expect(f.tabs).toHaveLength(0);
  });

  it("blocks a public name that resolves private", async () => {
    k = kit();
    const f = fakeLauncher();
    const bt = new BrowserTabs(f.launcher, publicUrlGuard(async () => ["127.0.0.1"]));
    const by = Object.fromEntries(createBrowserTools(bt).map((x) => [x.name, x]));
    expect((await by.browser_navigate?.run({ url: "https://rebind.example/" }, k.ctx()))?.preview).toMatch(/private/);
  });

  it("aborts a redirect or subresource to a private address through the launcher's guard", async () => {
    k = kit();
    const f = fakeLauncher();
    const { by } = tools(f.launcher);
    await by.browser_snapshot?.run({}, k.ctx());
    (f.tabs[0] as FakeTab).requests = ["http://169.254.169.254/latest"];
    const r = await by.browser_navigate?.run({ url: "https://example.com/" }, k.ctx());
    expect(r?.ok).toBe(false);
    expect(r?.preview).toMatch(/blocked/);
  });

  it("refuses non-http URLs and bad refs before touching the browser", async () => {
    k = kit();
    const f = fakeLauncher();
    const { by } = tools(f.launcher);
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:1", "about:blank", "x"]) {
      expect((await by.browser_navigate?.run({ url }, k.ctx()))?.ok, url).toBe(false);
    }
    expect((await by.browser_click?.run({ ref: "e1; drop" }, k.ctx()))?.ok).toBe(false);
    expect(f.tabs).toHaveLength(0);
  });

  it("returns NEEDS YOU for a password field and never types it", async () => {
    k = kit();
    const f = fakeLauncher();
    const { by } = tools(f.launcher);
    const r = await by.browser_type?.run({ ref: "pw", text: "hunter2" }, k.ctx());
    expect(r?.ok).toBe(false);
    expect(r?.preview).toMatch(/^NEEDS YOU/);
    expect(f.tabs[0]?.log.join()).not.toContain("hunter2");
  });

  it("flags CAPTCHA and sign-in pages as needing the user", async () => {
    k = kit();
    const f = fakeLauncher();
    const { by } = tools(f.launcher);
    await by.browser_snapshot?.run({}, k.ctx());
    const tab = f.tabs[0] as FakeTab;
    tab.page = '- heading "Verify you are human"\n- iframe "reCAPTCHA"';
    expect((await by.browser_snapshot?.run({}, k.ctx()))?.output).toMatch(/^NEEDS YOU: .*CAPTCHA/);
    tab.page = '- heading "Sign in"\n- textbox "Password"\n- button "Log in"';
    expect((await by.browser_navigate?.run({ url: "https://example.com/login" }, k.ctx()))?.output).toMatch(/^NEEDS YOU: .*sign-in/);
    tab.page = '- heading "News"';
    expect((await by.browser_snapshot?.run({}, k.ctx()))?.output).not.toMatch(/NEEDS YOU/);
  });

  it("stores screenshots as blobs", async () => {
    k = kit();
    const { by } = tools(fakeLauncher().launcher);
    const r = await by.browser_screenshot?.run({}, k.ctx());
    const id = /blob (\S+)/.exec(r?.output ?? "")?.[1] as string;
    expect([...(k.store.getBlob(id) ?? [])]).toEqual([137, 80, 78, 71]);
  });

  it("keeps one tab per workspace and closes it when the turn ends", async () => {
    k = kit();
    const f = fakeLauncher();
    const { bt, by } = tools(f.launcher);
    await by.browser_snapshot?.run({}, k.ctx());
    await by.browser_snapshot?.run({}, k.ctx("c2"));
    expect(f.tabs).toHaveLength(1);
    await bt.closeTurn("ws1");
    expect(f.tabs[0]?.closed).toBe(true);
    await by.browser_snapshot?.run({}, k.ctx("c3"));
    expect(f.tabs).toHaveLength(2);
    await bt.closeAll();
    expect(f.tabs[1]?.closed).toBe(true);
  });

  it("reports a launch failure as a failed result and retries next time", async () => {
    k = kit();
    let n = 0;
    const { by } = tools({ open: async () => { if (n++ === 0) throw new Error("Chrome for Testing is not installed. Run `oasis setup`."); return fakeLauncher().launcher.open(async () => undefined); } });
    const first = await by.browser_snapshot?.run({}, k.ctx());
    expect(first).toMatchObject({ ok: false });
    expect(first?.preview).toMatch(/oasis setup/);
    expect((await by.browser_snapshot?.run({}, k.ctx()))?.ok).toBe(true);
  });

  it("defaultBrowserPaths is ~/.oasis/browser/{chrome,profile}", () => {
    expect(defaultBrowserPaths("/Users/u")).toEqual({ chromeDir: "/Users/u/.oasis/browser/chrome", profileDir: "/Users/u/.oasis/browser/profile" });
    expect(defaultBrowserPaths().chromeDir.endsWith(".oasis/browser/chrome")).toBe(true);
  });

  it("finds the Chrome for Testing binary under the chrome folder without launching it", () => {
    const dir = tmpDir("oasis-d-chrome-");
    expect(findChromeBinary(dir)).toBeUndefined();
    const macos = join(dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS");
    mkdirSync(macos, { recursive: true });
    writeFileSync(join(macos, "Google Chrome for Testing"), "");
    expect(findChromeBinary(dir)).toBe(join(macos, "Google Chrome for Testing"));
  });
});
