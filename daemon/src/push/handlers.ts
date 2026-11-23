// Commands `push.register` (the phone's device token) and `push.configure` (the Mac's APNs setup, from the terminal UI).

import { createPrivateKey } from "node:crypto";
import type { CommandArgs, CommandName, Settings } from "../contract/index.ts";
import type { CommandHandler } from "../core/index.ts";
import type { KeySource } from "../daemon/keys.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import {
  DEFAULT_BUNDLE_ID, PUSH_CONFIG_ID, PUSH_DEVICES_ID, PUSH_KEY_ACCOUNT, pushStatus, type PushConfig, type PushDevices,
} from "./service.ts";

const ID10 = /^[A-Za-z0-9]{10}$/;
const BUNDLE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,150}[A-Za-z0-9])?$/;
const TOKEN = /^[0-9a-fA-F]{32,200}$/;

export interface PushHandlerDeps {
  keys: KeySource;
  /** The setup changed: drop the cached provider token. */
  changed(): void;
}

export function createPushHandlers(deps: PushHandlerDeps): CommandHandler<CommandName, never>[] {
  const register: CommandHandler<"push.register", undefined> = {
    cmd: "push.register",
    apply(tx, args, _p, ctx) {
      if (!ctx.device) throw new Error("push.register needs a paired device");
      if (!TOKEN.test(args.token)) throw new Error("bad device token");
      const all: PushDevices = { ...(tx.get<PushDevices>("settings", PUSH_DEVICES_ID) ?? {}) };
      all[ctx.device] = { token: args.token.toLowerCase(), environment: args.environment, updated_at: ctx.clock.now().toISOString() };
      // A phone reinstall gets a new pairing, but the same APNs token must not be sent twice.
      for (const [h, d] of Object.entries(all)) if (h !== ctx.device && d.token === all[ctx.device]!.token) delete all[h];
      tx.upsert("settings", PUSH_DEVICES_ID, all);
      return { registered: true };
    },
  };

  const configure: CommandHandler<"push.configure", undefined> = {
    cmd: "push.configure",
    async prepare(args: CommandArgs<"push.configure">, ctx) {
      // The APNs key stays on the Mac: only the terminal UI may set or remove it, never a phone.
      if (ctx?.source !== undefined && ctx.source !== "tui") throw new Error("set up push in the oasis terminal on the Mac");
      if (args.remove) {
        await deps.keys.remove(PUSH_KEY_ACCOUNT);
        return;
      }
      if (args.key_id !== undefined && !ID10.test(args.key_id)) throw new Error("the Key ID is 10 letters and digits");
      if (args.team_id !== undefined && !ID10.test(args.team_id)) throw new Error("the Team ID is 10 letters and digits");
      if (args.bundle_id !== undefined && !BUNDLE.test(args.bundle_id)) throw new Error("bad bundle id");
      if (args.key !== undefined) {
        try {
          createPrivateKey(args.key);
        } catch {
          throw new Error("that is not a valid .p8 private key");
        }
        if (!(await deps.keys.set(PUSH_KEY_ACCOUNT, args.key))) throw new Error("could not store the APNs key in the Keychain");
      } else if (!(await deps.keys.has(PUSH_KEY_ACCOUNT))) {
        throw new Error("no APNs key is stored yet: send the .p8 text as `key`");
      }
    },
    apply(tx, args, _p, ctx) {
      const cur = tx.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
      if (args.remove) tx.remove("settings", PUSH_CONFIG_ID);
      else {
        const old = tx.get<PushConfig>("settings", PUSH_CONFIG_ID);
        const key_id = args.key_id ?? old?.key_id;
        const team_id = args.team_id ?? old?.team_id;
        if (!key_id || !team_id) throw new Error("the Key ID and the Team ID are both needed");
        const next: PushConfig = { key_id, team_id, bundle_id: args.bundle_id ?? old?.bundle_id ?? DEFAULT_BUNDLE_ID, sandbox: args.sandbox ?? old?.sandbox ?? true };
        tx.upsert("settings", PUSH_CONFIG_ID, next);
      }
      const next: Partial<Settings> = { ...cur, push: pushStatus(tx, cur.push_enabled) };
      tx.upsert("settings", SETTINGS_ID, next);
      tx.afterCommit(() => {
        deps.changed();
        ctx.bus.emit("state", { entity: "setting", id: SETTINGS_ID, value: next });
      });
      return { configured: next.push!.configured };
    },
  };

  return [register, configure] as unknown as CommandHandler<CommandName, never>[];
}
