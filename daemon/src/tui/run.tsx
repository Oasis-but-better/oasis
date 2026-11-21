// `oasis` with no arguments in a terminal: render the TUI until the user quits.

import { render } from "ink";
import type { CliContext } from "../cli/context.ts";
import { App } from "./App.tsx";
import { realServices } from "./services.ts";

/** `screen: "setup"` re-runs the setup steps. Resolves with the exit code. */
export async function runTui(ctx: CliContext, screen?: "setup"): Promise<number> {
  let app: ReturnType<typeof render> | undefined;
  const exit = () => app?.unmount();
  const services = realServices(ctx, exit);
  app = render(<App services={services} {...(screen ? { initial: screen } : {})} />, { exitOnCtrlC: true });
  await app.waitUntilExit();
  return 0;
}
