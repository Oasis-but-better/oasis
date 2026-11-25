// `env.*` commands from the app and the Mac CLI. `env.set` stores the value in `prepare` and returns names only:
// the command log keeps the result, never the args, so the value is in no log, event or ack.
// `env.run` is not here: it streams, so the server routes it to the run host.

import type { CommandArgs, CommandName } from "../contract/index.ts";
import type { CommandHandler } from "../core/interfaces.ts";
import { CommandRefused } from "../core/refusal.ts";
import { looksProduction } from "./guard.ts";
import { NAME_RE } from "./manifest.ts";
import type { EnvService } from "./service.ts";

type AnyHandler = CommandHandler<CommandName, never>;

export function createEnvHandlers(env: EnvService): AnyHandler[] {
  const live = (id: string): string => {
    const ws = env.workspace(id);
    if (!ws) throw new Error(`unknown workspace: ${id}`);
    return id;
  };
  const later = (tx: { afterCommit(fn: () => void): void }, workspace: string) => tx.afterCommit(() => env.push(workspace));

  const list: CommandHandler<"env.list", undefined> = {
    cmd: "env.list",
    apply(_tx, args) {
      live(args.workspace);
      return { ...env.state(args.workspace) };
    },
  };

  const set: CommandHandler<"env.set", undefined> = {
    cmd: "env.set",
    prepare(args: CommandArgs<"env.set">) {
      live(args.workspace);
      if (!NAME_RE.test(args.name)) throw new Error("name must match [A-Z_][A-Z0-9_]*");
      if (args.value === "") throw new Error("value is empty");
      const production = env.tierOf(args.workspace, args.name) === "production" || looksProduction(args.value);
      if (production && !args.confirm) {
        throw new CommandRefused("needs_confirm", { name: args.name, reason: "This looks like a production value. Send it again with confirm to store it." });
      }
      env.set(args.workspace, args.name, args.value, args.by ?? "app");
      return Promise.resolve(undefined);
    },
    apply(tx, args) {
      tx.appendEvent(`agent:${args.workspace}`, { type: "env_value_set", name: args.name, by: args.by ?? "app" });
      later(tx, args.workspace);
      return { name: args.name, set: true }; // the value never comes back
    },
  };

  const remove: CommandHandler<"env.remove", undefined> = {
    cmd: "env.remove",
    prepare(args: CommandArgs<"env.remove">) {
      live(args.workspace);
      env.remove(args.workspace, args.name);
      return Promise.resolve(undefined);
    },
    apply(tx, args) {
      tx.appendEvent(`agent:${args.workspace}`, { type: "env_value_removed", name: args.name });
      later(tx, args.workspace);
      return { name: args.name, set: false };
    },
  };

  const approve: CommandHandler<"env.approve", undefined> = {
    cmd: "env.approve",
    apply(tx, args) {
      live(args.workspace);
      if (args.kind === "profile" && !args.name) throw new Error("a profile approval needs the profile name");
      env.approve(args.workspace, args.repo, args.kind, args.kind === "setup" ? "" : (args.name as string), args.hash);
      later(tx, args.workspace);
      return { approved: true };
    },
  };

  const check: CommandHandler<"env.check", undefined> = {
    cmd: "env.check",
    apply(tx, args) {
      live(args.workspace);
      later(tx, args.workspace);
      return { ...env.check(args.workspace) };
    },
  };

  return [list, set, remove, approve, check] as unknown as AnyHandler[];
}
