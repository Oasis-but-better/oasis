// Git over the network, never prompting. Without this, `git pull` on an https remote asks on the terminal
// for a username and password that GitHub no longer accepts. When gh is signed in, its token is the
// credential for this one command; the owner's global git config stays as it is.

import type { CliContext } from "./context.ts";
import type { RunResult } from "./runner.ts";

export const GH_FIX = "Fix: run gh auth login, then retry";

/** The environment that keeps git (and gh, which runs git) from prompting. */
export const noPromptEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" });

/** Run `git <args>` with prompting off and, when gh is signed in, gh as the credential helper. */
export async function gitNet(ctx: CliContext, args: string[], cwd?: string): Promise<RunResult> {
  const signedIn = (await ctx.runner.run("gh", ["auth", "status"], { timeoutMs: 15_000 })).code === 0;
  const helper = signedIn ? ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"] : [];
  return ctx.runner.run("git", [...helper, ...args], { ...(cwd ? { cwd } : {}), env: noPromptEnv(ctx.env) });
}
