// `workspace.open_app`: opens a vendor's desktop app on this Mac for a workspace. The folder is the one Oasis stored
// for the workspace, never a path from the client. The app opens in `prepare`, once per command id; `apply` only answers.

import type { CommandArgs, CommandName, DesktopAppProvider, Workspace } from "../contract/index.ts";
import type { CommandHandler } from "../core/index.ts";
import type { Runner } from "../cli/runner.ts";
import { findDesktopApp, openAppArgv, realAppFs, type AppFs } from "./desktopApps.ts";

export const OPEN_BIN = "/usr/bin/open";

const MISSING: Record<DesktopAppProvider, string> = {
  "claude-code": "The Claude app is not installed on this Mac",
  codex: "The ChatGPT app (it includes Codex) is not installed on this Mac",
  antigravity: "The Antigravity app is not installed on this Mac",
};

export interface OpenAppResult {
  opened: true;
  app: string;
  /** False when the app has no way to take a folder: it opened without one. */
  with_folder: boolean;
}

export function createOpenAppHandler(deps: { run: Runner; fs?: AppFs; home: string }): CommandHandler<CommandName, never> {
  const fs = deps.fs ?? realAppFs;
  const handler: CommandHandler<"workspace.open_app", OpenAppResult> = {
    cmd: "workspace.open_app",
    async prepare(args: CommandArgs<"workspace.open_app">, ctx) {
      const ws = ctx.store.get<Workspace>("workspaces", args.workspace);
      if (!ws) throw new Error(`unknown workspace: ${args.workspace}`);
      const app = findDesktopApp(args.provider, fs, deps.home);
      if (!app) throw new Error(MISSING[args.provider]);
      if (!fs.exists(ws.folder)) throw new Error(`the folder of ${ws.id} is missing on this Mac: ${ws.folder}`);
      const { argv, with_folder } = openAppArgv(args.provider, app.path, ws.folder);
      const r = await deps.run.run(OPEN_BIN, argv, { timeoutMs: 15_000 });
      if (r.code !== 0) throw new Error(`could not open ${app.name}: ${r.stderr.trim() || `open exited ${r.code}`}`);
      return { opened: true, app: app.name, with_folder };
    },
    apply: (_tx, _args, opened) => opened,
  };
  return handler as unknown as CommandHandler<CommandName, never>;
}
