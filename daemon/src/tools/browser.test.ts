import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BrowserTabs, createBrowserTools, findChromeBinary, type BrowserLauncher, type BrowserTab } from "./browser.ts";
import { kit, tmpDir, type Kit } from "./testkit.ts";

let k: Kit;
afterEach(() => k?.close());

interface FakeTab extends BrowserTab {
  log: string[];
  page: string;
  closed: boolean;
}

function fakeLauncher() {
  const tabs: FakeTab[] = [];
  const launcher: BrowserLauncher = {
    async open() {
      const t: FakeTab = {
        log: [], page: "- heading \"Hello\" [ref=e1]\n- button \"Go\" [ref=e2]", closed: false,
        async navigate(url) {
          t.log.push(`nav ${url}`);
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
  const bt = new BrowserTabs(launcher);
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
    const { by } = tools({ open: async () => { if (n++ === 0) throw new Error("Chrome for Testing is not installed. Run `oasis setup`."); return fakeLauncher().launcher.open(); } });
    const first = await by.browser_snapshot?.run({}, k.ctx());
    expect(first).toMatchObject({ ok: false });
    expect(first?.preview).toMatch(/oasis setup/);
    expect((await by.browser_snapshot?.run({}, k.ctx()))?.ok).toBe(true);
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
