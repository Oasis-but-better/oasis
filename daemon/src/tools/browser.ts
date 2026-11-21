// browser_* tools on Playwright, driving a dedicated Chrome for Testing (never the user's Chrome).
// Everything goes through `BrowserLauncher`; tests use a fake. Nothing here downloads or launches a
// browser unless `playwrightLauncher` is used by the daemon.

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { LeadTool } from "../core/index.ts";
import { assertPublicUrl, defaultResolver, type Resolver } from "./web.ts";
import { asObj, clip, fail, guarded, InputError, ok, reqStr, str } from "./util.ts";

export interface BrowserTab {
  navigate(url: string): Promise<{ url: string; title: string }>;
  /** Accessibility snapshot as text. Interactive elements carry a `[ref=eN]` tag. */
  snapshot(): Promise<string>;
  click(ref: string): Promise<void>;
  /** Types into the element. Returns `{ refused }` for a password field: the agent never types passwords. */
  type(ref: string, text: string, submit: boolean): Promise<{ refused?: string }>;
  screenshot(): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** Rejects (throws) for a URL the browser must not load: non-http(s), loopback, private, link-local, metadata. */
export type UrlGuard = (url: string) => Promise<void>;

export function publicUrlGuard(resolve: Resolver = defaultResolver): UrlGuard {
  const cache = new Map<string, Promise<void>>();
  return async (raw) => {
    const u = new URL(httpUrl(raw));
    let p = cache.get(u.host);
    if (!p) {
      p = assertPublicUrl(u, { resolve }).then(() => undefined);
      cache.set(u.host, p);
      p.catch(() => cache.delete(u.host));
    }
    await p;
  };
}

export interface BrowserLauncher {
  /**
   * Open a fresh tab in the dedicated browser. `allow` must be called with the URL of every request the
   * tab makes (navigations, redirects, subresources); the request is aborted when it rejects.
   */
  open(allow: UrlGuard): Promise<BrowserTab>;
}

/** One tab per workspace, opened on first use. The loop (or the daemon) calls `closeTurn` when a turn ends. */
export class BrowserTabs {
  private readonly tabs = new Map<string, Promise<BrowserTab>>();
  constructor(
    private readonly launcher: BrowserLauncher,
    readonly guard: UrlGuard = publicUrlGuard(),
  ) {}

  tab(workspace: string): Promise<BrowserTab> {
    let t = this.tabs.get(workspace);
    if (!t) {
      t = this.launcher.open(this.guard);
      t.catch(() => this.tabs.delete(workspace));
      this.tabs.set(workspace, t);
    }
    return t;
  }

  async closeTurn(workspace: string): Promise<void> {
    const t = this.tabs.get(workspace);
    if (!t) return;
    this.tabs.delete(workspace);
    try {
      await (await t).close();
    } catch {
      // The tab may already be gone.
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.tabs.keys()].map((w) => this.closeTurn(w)));
  }
}

const NEEDS_YOU = /captcha|recaptcha|hcaptcha|verify (that )?you are (a )?human|are you a robot|unusual traffic|type="password"|textbox "?password|password.*textbox/i;
const LOGIN = /\b(sign in|log in|login)\b/i;

function needsYouNote(snapshot: string): string {
  if (/captcha|recaptcha|hcaptcha|verify (that )?you are (a )?human|are you a robot|unusual traffic/i.test(snapshot)) {
    return "NEEDS YOU: the page shows a CAPTCHA or bot check. Do not try to solve it. Ask the user to finish it in the browser window with oasis.ask_user.\n\n";
  }
  if (NEEDS_YOU.test(snapshot) && LOGIN.test(snapshot)) {
    return "NEEDS YOU: the page asks for a sign-in. Never type a password. Ask the user to sign in in the browser window (`oasis browser`), then continue.\n\n";
  }
  return "";
}

function httpUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new InputError(`not a URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new InputError("only http and https URLs are allowed");
  return u.toString();
}

export function createBrowserTools(tabs: BrowserTabs): LeadTool[] {
  const MAX_SNAPSHOT = 40_000;

  const navigate: LeadTool = {
    name: "browser_navigate",
    description: "Open a URL (http or https) in the dedicated browser tab and return the page as an accessibility snapshot. The browser keeps the user's sign-ins.",
    effect: "readOnly",
    schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    run: (input, ctx) =>
      guarded(async () => {
        const url = httpUrl(reqStr(asObj(input), "url", 2000));
        await tabs.guard(url);
        const tab = await tabs.tab(ctx.workspace);
        const nav = await tab.navigate(url);
        // A redirect the launcher's request guard missed still must not leave the page on a private host.
        await tabs.guard(nav.url);
        const snap = await tab.snapshot();
        return ok(`Opened ${nav.title || nav.url}`, `${needsYouNote(snap)}URL: ${nav.url}\nTitle: ${nav.title}\n\n${clip(snap, MAX_SNAPSHOT)}`);
      }),
  };

  const snapshot: LeadTool = {
    name: "browser_snapshot",
    description: "Snapshot the current page as text. Elements you can act on carry a ref such as [ref=e12].",
    effect: "readOnly",
    schema: { type: "object", properties: {} },
    run: (_i, ctx) =>
      guarded(async () => {
        const snap = await (await tabs.tab(ctx.workspace)).snapshot();
        return ok("Snapshot", `${needsYouNote(snap)}${clip(snap, MAX_SNAPSHOT)}`);
      }),
  };

  const click: LeadTool = {
    name: "browser_click",
    description: "Click an element by its ref from the last snapshot. Returns a fresh snapshot.",
    effect: "readOnly",
    schema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
    run: (input, ctx) =>
      guarded(async () => {
        const ref = reqStr(asObj(input), "ref", 50);
        if (!/^[A-Za-z0-9_-]+$/.test(ref)) throw new InputError("ref must look like e12");
        const tab = await tabs.tab(ctx.workspace);
        await tab.click(ref);
        const snap = await tab.snapshot();
        return ok(`Clicked ${ref}`, `${needsYouNote(snap)}${clip(snap, MAX_SNAPSHOT)}`);
      }),
  };

  const type: LeadTool = {
    name: "browser_type",
    description: "Type text into an element by ref, optionally pressing Enter. Never use it for passwords: it refuses password fields.",
    effect: "readOnly",
    schema: {
      type: "object",
      properties: { ref: { type: "string" }, text: { type: "string" }, submit: { type: "boolean" } },
      required: ["ref", "text"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const ref = reqStr(o, "ref", 50);
        if (!/^[A-Za-z0-9_-]+$/.test(ref)) throw new InputError("ref must look like e12");
        const text = str(o, "text", { max: 5000 }) as string;
        const tab = await tabs.tab(ctx.workspace);
        const r = await tab.type(ref, text, o.submit === true);
        if (r.refused) {
          return fail(`NEEDS YOU: ${r.refused} Ask the user to enter it in the browser window.`);
        }
        const snap = await tab.snapshot();
        return ok(`Typed into ${ref}`, `${needsYouNote(snap)}${clip(snap, MAX_SNAPSHOT)}`);
      }),
  };

  const screenshot: LeadTool = {
    name: "browser_screenshot",
    description: "Take a PNG screenshot of the current page. It is saved as a blob; the result gives its id.",
    effect: "readOnly",
    schema: { type: "object", properties: {} },
    run: (_i, ctx) =>
      guarded(async () => {
        const png = await (await tabs.tab(ctx.workspace)).screenshot();
        const id = ctx.store.putBlob("screenshot", png);
        return ok("Screenshot taken", `Screenshot saved as blob ${id} (${png.byteLength} bytes, image/png).`);
      }),
  };

  return [navigate, snapshot, click, type, screenshot];
}

// ---- Real launcher (Playwright). Not used in tests. ----

export interface PlaywrightOptions {
  /** `~/.oasis/browser/chrome`: where `oasis setup` put Chrome for Testing. */
  chromeDir: string;
  /** `~/.oasis/browser/profile`. */
  profileDir: string;
}

/** The dedicated browser's folders under a home directory. Never the user's Chrome. */
export function defaultBrowserPaths(home: string = homedir()): PlaywrightOptions {
  return { chromeDir: join(home, ".oasis", "browser", "chrome"), profileDir: join(home, ".oasis", "browser", "profile") };
}

/** Find the Chrome for Testing binary under `chromeDir` (macOS app bundle layout). */
export function findChromeBinary(chromeDir: string): string | undefined {
  const stack = [chromeDir];
  for (let depth = 0; stack.length && depth < 2000; depth++) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isFile() && e.name === "Google Chrome for Testing" && dir.endsWith(join("Contents", "MacOS"))) return p;
      if (e.isDirectory()) stack.push(p);
    }
  }
  return undefined;
}

export function playwrightLauncher(opts: PlaywrightOptions = defaultBrowserPaths()): BrowserLauncher {
  let ctxPromise: Promise<import("playwright-core").BrowserContext> | undefined;
  const context = () => {
    ctxPromise ??= (async () => {
      const bin = findChromeBinary(opts.chromeDir);
      if (!bin || !existsSync(bin)) throw new Error("Chrome for Testing is not installed. Run `oasis setup`.");
      const { chromium } = await import("playwright-core");
      // Headful on purpose, and the persistent profile keeps sign-ins. Never the user's Chrome.
      const c = await chromium.launchPersistentContext(opts.profileDir, {
        executablePath: bin,
        headless: false,
        viewport: null,
        args: ["--no-first-run", "--no-default-browser-check"],
      });
      c.on("close", () => {
        ctxPromise = undefined;
      });
      return c;
    })();
    ctxPromise.catch(() => {
      ctxPromise = undefined;
    });
    return ctxPromise;
  };
  return {
    async open(allow) {
      const page = await (await context()).newPage();
      // Every request the page makes (navigation, redirect hop, subresource) passes the guard, or is aborted.
      // Chrome resolves DNS itself, so this checks the name, not the connection.
      await page.route("**/*", async (route) => {
        try {
          await allow(route.request().url());
        } catch {
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });
      const loc = (ref: string) => page.locator(`aria-ref=${ref}`);
      return {
        async navigate(url) {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
          return { url: page.url(), title: await page.title() };
        },
        snapshot: () => page.ariaSnapshot({ mode: "ai", timeout: 15_000 } as never) as Promise<string>,
        async click(ref) {
          await loc(ref).click({ timeout: 10_000 });
          await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
        },
        async type(ref, text, submit) {
          const el = loc(ref);
          const isPassword = await el.evaluate((n) => (n as HTMLInputElement).type === "password", undefined, { timeout: 10_000 });
          if (isPassword) return { refused: "That field is a password field. The agent never types passwords." };
          await el.fill(text, { timeout: 10_000 });
          if (submit) await el.press("Enter");
          return {};
        },
        screenshot: () => page.screenshot({ type: "png" }),
        close: () => page.close(),
      };
    },
  };
}
