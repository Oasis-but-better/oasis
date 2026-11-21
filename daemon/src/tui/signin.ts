// Browser sign-in through pi-ai OAuth. `Models.login` runs the provider's flow and writes the token through the
// credential store, which is the Keychain. This file only connects the flow to the terminal: prompts go to the UI,
// the sign-in URL opens in the browser. A token is never shown.

import type { AuthEvent, AuthInteraction, AuthPrompt, Credential } from "@earendil-works/pi-ai";

/** The slice of pi-ai `Models` that signing in needs. */
export interface AuthModels {
  login(providerId: string, type: "oauth", interaction: AuthInteraction): Promise<Credential>;
  getAuth(providerId: string): Promise<unknown>;
}

export interface SignInUi {
  /** Show a prompt, resolve with the answer. Reject (or never resolve) when `prompt.signal` aborts. */
  prompt(p: AuthPrompt): Promise<string>;
  /** Progress, the sign-in URL, a device code. */
  notify(e: AuthEvent): void;
}

export interface SignInOptions {
  /** Open a URL in the default browser. */
  openUrl: (url: string) => void;
  signal?: AbortSignal;
}

/** Resolves when the credential is stored and resolves to request auth. Rejects with a readable message otherwise. */
export async function signIn(models: AuthModels, provider: string, ui: SignInUi, opts: SignInOptions): Promise<void> {
  const interaction: AuthInteraction = {
    ...(opts.signal ? { signal: opts.signal } : {}),
    prompt: (p) => ui.prompt(p),
    notify(e) {
      ui.notify(e);
      if (e.type === "auth_url") opts.openUrl(e.url);
      else if (e.type === "device_code" && e.openBrowserOnConfirm !== false) opts.openUrl(e.verificationUri);
    },
  };
  try {
    await models.login(provider, "oauth", interaction);
  } catch (e) {
    throw new Error(`sign-in failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!(await models.getAuth(provider))) throw new Error("sign-in finished, but no usable token was stored");
}
