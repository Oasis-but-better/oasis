// Command handlers for the AFK Sandcastle factory: factory.start, factory.stop, factory.retry, factory.merge.

import type { CommandArgs, CommandName, FactoryLoopState, FactoryRun } from "../contract/index.ts";
import type { CommandHandler } from "../core/index.ts";
import type { FactoryRunner } from "./engine.ts";

export function createFactoryHandlers(factory: FactoryRunner): CommandHandler<CommandName, never>[] {
  const start: CommandHandler<"factory.start", FactoryLoopState> = {
    cmd: "factory.start",
    async prepare(args: CommandArgs<"factory.start">) {
      return factory.startLoop(args);
    },
    apply(_tx, _args, state) {
      return { started: true, state };
    },
  };

  const stop: CommandHandler<"factory.stop", FactoryLoopState | undefined> = {
    cmd: "factory.stop",
    async prepare(args: CommandArgs<"factory.stop">) {
      return factory.stopLoop(args.workspace, args.repo);
    },
    apply(_tx, _args, state) {
      return { stopped: true, ...(state ? { state } : {}) };
    },
  };

  const retry: CommandHandler<"factory.retry", FactoryRun> = {
    cmd: "factory.retry",
    async prepare(args: CommandArgs<"factory.retry">) {
      return factory.retryRun(args.id);
    },
    apply(_tx, _args, run) {
      return { retried: true, run };
    },
  };

  const merge: CommandHandler<"factory.merge", FactoryRun> = {
    cmd: "factory.merge",
    async prepare(args: CommandArgs<"factory.merge">) {
      return factory.mergeRun(args.id);
    },
    apply(_tx, _args, run) {
      return { merged: true, run };
    },
  };

  return [start, stop, retry, merge] as unknown as CommandHandler<CommandName, never>[];
}
