// `oasis` with no arguments in a terminal: the TUI, in the alternate screen, until q.
// A program that needs the terminal (sudo, a sign-in) runs with the TUI unmounted, then the TUI comes back on the same screen.

import { render } from "ink";
import type { CliContext } from "../cli/context.ts";
import { App, type ScreenId } from "./App.tsx";
import { createJobs } from "./jobs.ts";
import { makeServices, type Services, type Suspended } from "./services.ts";

/** Wait for Enter in the plain terminal, so the owner reads the output before the TUI comes back. */
const PAUSE = '"$@"; s=$?; printf "\\nPress Enter to return to oasis "; read _; exit $s';

export async function runTui(ctx: CliContext): Promise<number> {
  let screen: ScreenId = "overview";
  let app: ReturnType<typeof render> | undefined;
  let quit!: () => void;
  const done = new Promise<void>((r) => (quit = r));
  let services: Services;

  const mount = () => {
    app = render(<App services={services} initial={screen} onScreen={(s) => (screen = s)} />, { exitOnCtrlC: true, alternateScreen: true });
    // Ctrl+C unmounts on its own: treat it as quit.
    void app.waitUntilExit().then(() => {
      if (!suspended) quit();
    });
  };
  let suspended = false;

  const suspend = async (cmd: string, args: readonly string[]): Promise<Suspended> => {
    suspended = true;
    app?.unmount();
    await app?.waitUntilExit().catch(() => undefined);
    // Hand the terminal over: cooked mode, and this process stops reading so the program gets every key.
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(`\n$ ${[cmd, ...args].join(" ")}\n`);
    const r = await ctx.runner.run("/bin/sh", ["-c", PAUSE, "sh", cmd, ...args], { inherit: true, timeoutMs: 60 * 60_000 });
    suspended = false;
    mount();
    return r.code === 0 ? { ok: true, message: `${cmd} finished` } : { ok: false, message: r.notFound ? `${cmd} not found` : `${cmd} exited ${r.code}` };
  };

  services = makeServices(ctx, { jobs: createJobs(), suspend, exit: () => (app?.unmount(), quit()) });
  mount();
  await done;
  return 0;
}
