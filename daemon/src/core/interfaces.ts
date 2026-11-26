// The seams between daemon subsystems.

import type { Command, CommandArgs, CommandName, PlanLimit, StateFrame, WorkerProvider } from "../contract/index.ts";
import type { Store, Tx } from "../store/index.ts";

/** Injectable time. Everything that reads the time takes one. */
export interface Clock {
  now(): Date;
}

/** Typed in-process pub/sub between modules. `on` returns an unsubscribe function. */
export interface Bus<M extends Record<string, unknown> = BusTopics> {
  on<K extends keyof M>(topic: K, handler: (payload: M[K]) => void): () => void;
  emit<K extends keyof M>(topic: K, payload: M[K]): void;
}

export interface BusTopics extends Record<string, unknown> {
  /** An entity changed. The server sends it as a `state` frame. */
  state: Pick<StateFrame, "entity" | "id" | "value">;
}

/** Reads one provider account's plan windows. */
export interface LimitReader {
  readonly provider: WorkerProvider;
  read(): Promise<PlanLimit[]>;
}

export interface CommandContext {
  /** Present only inside `apply`: writes through it are atomic with the command id. */
  tx: Tx;
  store: Store;
  clock: Clock;
  bus: Bus;
  /** Which client sent the command: "tui" for the terminal, "ios" otherwise. */
  source?: string;
  /** Hash of the pairing token the command came in on. */
  device?: string;
}

export interface CommandHandler<C extends CommandName = CommandName, P = undefined> {
  readonly cmd: C;
  prepare?(args: CommandArgs<C>, ctx: Omit<CommandContext, "tx">): Promise<P>;
  apply(tx: Tx, args: CommandArgs<C>, prepared: P, ctx: Omit<CommandContext, "tx">): unknown;
}

export type { Command };
