// A command handler throws this to refuse with a structured reply. The server sends `error` and `result` in the ack.

export class CommandRefused extends Error {
  readonly result: Record<string, unknown>;
  constructor(code: string, result: Record<string, unknown> = {}) {
    super(code);
    this.result = { error: code, ...result };
  }
}
