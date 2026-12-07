// One job at a time: a CLI function run with an Io that collects its lines and turns its questions into prompts on screen.
// Screens read the state through `useJob`; the output pane draws it.

import type { Io } from "../cli/context.ts";

export type Prompt =
  | { kind: "confirm"; question: string; defaultYes: boolean; answer: (yes: boolean) => void }
  | { kind: "ask"; question: string; answer: (text: string) => void };

export interface JobState {
  title: string;
  status: "idle" | "running" | "ok" | "failed";
  lines: string[];
  prompt?: Prompt;
  /** Counts finished jobs, so screens reload after one. */
  seq: number;
  /** The screen the job was started from. */
  source?: string;
  /** Set when an action was refused because a job runs; cleared by the next job or `clear`. */
  refused?: string;
}

export interface Jobs {
  get(): JobState;
  subscribe(fn: () => void): () => void;
  /** Run `fn` with a prompting Io. A second job while one runs is refused (returns false). */
  run(title: string, fn: (io: Io) => Promise<number | boolean | void>, source?: string): Promise<boolean>;
  /** Hide a finished job (a screen switch). A running job stays. */
  clear(): void;
  /** Show a line in the output pane outside a job (a refused action, a note). */
  note(title: string, line: string, ok?: boolean): void;
}

const MAX_LINES = 500;

export function createJobs(): Jobs {
  let state: JobState = { title: "", status: "idle", lines: [], seq: 0 };
  const subs = new Set<() => void>();
  const set = (next: Partial<JobState>) => {
    state = { ...state, ...next };
    for (const fn of subs) fn();
  };
  const push = (line: string) => set({ lines: [...state.lines, line].slice(-MAX_LINES) });
  const io: Io = {
    say: (line = "") => push(line),
    ask: (question) =>
      new Promise((resolve) =>
        set({ prompt: { kind: "ask", question: question.trim(), answer: (text) => (push(`${question.trim()} ${text}`), set({ prompt: undefined }), resolve(text)) } }),
      ),
    confirm: (question, defaultYes = true) =>
      new Promise((resolve) =>
        set({
          prompt: {
            kind: "confirm",
            question: question.trim(),
            defaultYes,
            answer: (yes) => (push(`${question.trim()} ${yes ? "yes" : "no"}`), set({ prompt: undefined }), resolve(yes)),
          },
        }),
      ),
  };
  return {
    get: () => state,
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    async run(title, fn, source) {
      if (state.status === "running") {
        set({ refused: `A job is already running: ${state.title}. "${title}" did not start.` });
        return false;
      }
      set({ title, status: "running", lines: [], prompt: undefined, source, refused: undefined });
      let ok = false;
      try {
        const r = await fn(io);
        ok = r === undefined || r === true || r === 0;
      } catch (e) {
        push(`error: ${(e as Error).message}`);
      }
      set({ status: ok ? "ok" : "failed", prompt: undefined, seq: state.seq + 1 });
      return ok;
    },
    clear() {
      if (state.status === "running") return set({ refused: undefined });
      set({ title: "", status: "idle", lines: [], prompt: undefined, source: undefined, refused: undefined });
    },
    note(title, line, ok = true) {
      if (state.status === "running") return;
      set({ title, status: ok ? "ok" : "failed", lines: [line], prompt: undefined });
    },
  };
}
