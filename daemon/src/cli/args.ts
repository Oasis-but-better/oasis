// Argument parsing. A flag is a boolean, or takes the next token; `--repo` takes every token up to the next flag.

export interface Args {
  positional: string[];
  flags: Map<string, string[] | true>;
}

const VALUE_FLAGS = new Set(["--revoke", "-n", "--ref", "--repo", "--create", "--workspace", "--schedule", "--name", "--file", "--remove", "--sandbox", "--concurrency", "--model"]);
const MULTI_FLAGS = new Set(["--repo", "--remove"]);

export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[] | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!(a.startsWith("-") && a.length > 1)) {
      positional.push(a);
      continue;
    }
    if (!VALUE_FLAGS.has(a)) {
      flags.set(a, true);
      continue;
    }
    const values: string[] = [];
    do {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) break;
      values.push(next);
      i++;
    } while (MULTI_FLAGS.has(a));
    flags.set(a, [...((flags.get(a) as string[] | undefined) ?? []), ...values]);
  }
  return { positional, flags };
}

export const flagValues = (a: Args, name: string): string[] => {
  const v = a.flags.get(name);
  return Array.isArray(v) ? v : [];
};

export const flagStr = (a: Args, name: string): string | undefined => flagValues(a, name)[0];
