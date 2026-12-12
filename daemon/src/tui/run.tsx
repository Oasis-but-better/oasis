// `oasis` with no arguments in a terminal: the TUI, in the alternate screen, until q.
// A program that needs the terminal (sudo, a sign-in) runs with the TUI unmounted, then the TUI comes back on the same screen.

import { render } from "ink";
import type { CliContext } from "../cli/context.ts";
import { stopChildren } from "../cli/runner.ts";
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
    app = render(<App services={services} initial={screen} onScreen={(s) => (screen = s)} />, { exitOnCtrlC: false, alternateScreen: true });
    void app.waitUntilExit().then(() => {
      if (!suspended) quit();
    });
  };
  let suspended = false;

  const suspend = async (cmd: string, args: readonly string[], opts?: { cwd?: string }): Promise<Suspended> => {
    suspended = true;
    app?.unmount();
    await app?.waitUntilExit().catch(() => undefined);
    // Hand the terminal over: cooked mode, and this process stops reading so the program gets every key.
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(`\n$ ${[cmd, ...args].join(" ")}\n(Ctrl+C cancels and returns to oasis)\n`);
    // Ctrl+C goes to the whole foreground group: the program stops, this process stays and brings the TUI back.
    let interrupted = false;
    const onInt = () => void (interrupted = true);
    process.on("SIGINT", onInt);
    const r = await ctx.runner.run("/bin/sh", ["-c", PAUSE, "sh", cmd, ...args], {
      inherit: true,
      timeoutMs: 60 * 60_000,
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
    });
    process.off("SIGINT", onInt);
    suspended = false;
    mount();
    if (interrupted) return { ok: false, message: `${cmd} cancelled` };
    return r.code === 0 ? { ok: true, message: `${cmd} finished` } : { ok: false, message: r.notFound ? `${cmd} not found` : `${cmd} exited ${r.code}` };
  };

  services = makeServices(ctx, { jobs: createJobs(), suspend, exit: () => (stopChildren(), app?.unmount(), quit()) });
  mount();
  await done;
  return 0;
}
