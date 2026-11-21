// Lead agent: provider, model, auth (key or browser sign-in), one live check, compaction limit, save.
// Reused by first-run setup and by Settings.

import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { Box, Text, useInput } from "ink";
import { Fragment, useEffect, useRef, useState, type ReactElement } from "react";
import type { Commander } from "./client.ts";
import { liveCheck, saveKey, saveLead, type CheckOutcome, type LeadChoice } from "./leadChoice.ts";
import {
  buildModelRows, buildProviderRows, defaultCompaction, formatPrice, formatTokens, parseTokens, type ModelRow, type ProviderRow,
} from "./registry.ts";
import { useServices } from "./services.ts";
import { signIn } from "./signin.ts";
import { Hint, Note, Pick, TextField, Title } from "./ui.tsx";

type Stage =
  | { s: "provider" }
  | { s: "model"; provider: ProviderRow }
  | { s: "method"; provider: ProviderRow; model: ModelRow }
  | { s: "key"; provider: ProviderRow; model: ModelRow; stored: boolean }
  | { s: "oauth"; provider: ProviderRow; model: ModelRow }
  | { s: "check"; provider: ProviderRow; model: ModelRow; outcome: CheckOutcome | undefined }
  | { s: "limit"; provider: ProviderRow; model: ModelRow; error?: string }
  | { s: "save"; choice: LeadChoice; error?: string };

export interface LeadSetupProps {
  client: Commander;
  onDone: (choice: LeadChoice) => void;
  onCancel: () => void;
}

const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n - 1) + " " : s.padEnd(n));

export function LeadSetup({ client, onDone, onCancel }: LeadSetupProps) {
  const svc = useServices();
  const [stage, setStage] = useState<Stage>({ s: "provider" });
  const providers = useRef(buildProviderRows(svc.models)).current;
  // A typed key is held only until the live check ends.
  const typedKey = useRef<string | undefined>(undefined);

  const toAuth = async (provider: ProviderRow, model: ModelRow) => {
    if (provider.key && provider.oauth) return setStage({ s: "method", provider, model });
    if (provider.oauth) return setStage({ s: "oauth", provider, model });
    if (provider.key) return setStage({ s: "key", provider, model, stored: await svc.keys.has(provider.id) });
    setStage({ s: "limit", provider, model }); // ambient credentials: nothing to store
  };

  const runCheck = async (provider: ProviderRow, model: ModelRow) => {
    setStage({ s: "check", provider, model, outcome: undefined });
    const outcome = await liveCheck(provider.id, typedKey.current, svc.fetch, () => svc.ctx.clock.now().toISOString());
    typedKey.current = undefined;
    setStage({ s: "check", provider, model, outcome });
  };

  // Each stage is its own subtree, so a list or field never keeps state from the stage before.
  const view = ((): ReactElement => {
  switch (stage.s) {
    case "provider":
      return (
        <Box flexDirection="column">
          <Title>Lead agent: provider</Title>
          <Text dimColor>{pad("provider", 28)}{pad("id", 24)}{pad("models", 8)}auth</Text>
          <Pick
            items={providers}
            match={(p) => `${p.name} ${p.id}`}
            height={14}
            render={(p, sel) => (
              <Text bold={sel}>{pad(p.name, 28)}{pad(p.id, 24)}{pad(String(p.models), 8)}{p.auth}</Text>
            )}
            onSelect={(provider) => setStage({ s: "model", provider })}
            onCancel={onCancel}
          />
          <Hint>Up/Down choose, Enter select, / filter, Esc back</Hint>
        </Box>
      );
    case "model": {
      const rows = buildModelRows(svc.models, stage.provider.id);
      const start = Math.max(0, rows.findIndex((r) => r.isDefault));
      return (
        <Box flexDirection="column">
          <Title>Lead agent: model ({stage.provider.name})</Title>
          <Text dimColor>{pad("model", 34)}{pad("window", 9)}{pad("max out", 9)}$/1M in · cached · out</Text>
          <Pick
            items={rows}
            match={(m) => `${m.name} ${m.id}`}
            start={start}
            height={14}
            render={(m, sel) => (
              <Text bold={sel}>{pad(m.id, 34)}{pad(formatTokens(m.window), 9)}{pad(formatTokens(m.maxOutput), 9)}{formatPrice(m.price)}{m.isDefault ? "  (default)" : ""}</Text>
            )}
            onSelect={(model) => void toAuth(stage.provider, model)}
            onCancel={() => setStage({ s: "provider" })}
          />
          <Hint>Enter select, / filter, Esc back</Hint>
        </Box>
      );
    }
    case "method":
      return (
        <Box flexDirection="column">
          <Title>{stage.provider.name}: how to sign in</Title>
          <Pick
            items={[{ id: "key", name: "API key" }, { id: "oauth", name: `Browser sign-in (${stage.provider.oauth?.name})` }]}
            render={(m) => <Text>{m.name}</Text>}
            onSelect={async (m) =>
              m.id === "key"
                ? setStage({ s: "key", provider: stage.provider, model: stage.model, stored: await svc.keys.has(stage.provider.id) })
                : setStage({ s: "oauth", provider: stage.provider, model: stage.model })
            }
            onCancel={() => setStage({ s: "model", provider: stage.provider })}
          />
        </Box>
      );
    case "key":
      return (
        <Box flexDirection="column">
          <Title>{stage.provider.name}: API key</Title>
          <Text dimColor>Stored in the macOS Keychain under "{stage.provider.id}". Input is hidden.</Text>
          <TextField
            label="API key:"
            hidden
            placeholder={stage.stored ? "Enter to keep the stored key" : ""}
            onCancel={() => setStage({ s: "model", provider: stage.provider })}
            onSubmit={async (value) => {
              const key = value.trim();
              if (key === "") {
                if (stage.stored) return void runCheck(stage.provider, stage.model);
                return;
              }
              try {
                await saveKey(client, stage.provider.id, key);
              } catch (e) {
                return setStage({ s: "check", provider: stage.provider, model: stage.model, outcome: { ok: false, detail: (e as Error).message } });
              }
              typedKey.current = key;
              void runCheck(stage.provider, stage.model);
            }}
          />
        </Box>
      );
    case "oauth":
      return <OAuthStep provider={stage.provider} onBack={() => setStage({ s: "model", provider: stage.provider })} onDone={() => setStage({ s: "limit", provider: stage.provider, model: stage.model })} />;
    case "check":
      return (
        <Box flexDirection="column">
          <Title>{stage.provider.name}: check</Title>
          {stage.outcome ? <Note ok={stage.outcome.ok}>{stage.outcome.detail}</Note> : <Text dimColor>checking…</Text>}
          {stage.outcome ? (
            <Pick
              items={[stage.outcome.ok ? "Continue" : "Continue anyway", "Enter a different key", "Back to models"]}
              render={(t) => <Text>{t}</Text>}
              onSelect={(t) =>
                t.startsWith("Continue")
                  ? setStage({ s: "limit", provider: stage.provider, model: stage.model })
                  : t.startsWith("Enter")
                    ? setStage({ s: "key", provider: stage.provider, model: stage.model, stored: false })
                    : setStage({ s: "model", provider: stage.provider })
              }
              onCancel={() => setStage({ s: "model", provider: stage.provider })}
            />
          ) : null}
        </Box>
      );
    case "limit": {
      const def = defaultCompaction(stage.model.window);
      return (
        <Box flexDirection="column">
          <Title>Compaction limit</Title>
          <Text dimColor>The lead compacts its context above this many tokens. Window: {formatTokens(stage.model.window)}. Default: 80% = {formatTokens(def)}.</Text>
          <TextField
            label="Tokens:"
            initial={String(def)}
            onCancel={() => setStage({ s: "model", provider: stage.provider })}
            onSubmit={(v) => {
              const n = v.trim() === "" ? def : parseTokens(v);
              if (n === undefined) return setStage({ ...stage, error: "Type a whole number, like 800000 or 800k." });
              if (n > stage.model.window) return setStage({ ...stage, error: `Above the model window (${stage.model.window}).` });
              setStage({ s: "save", choice: { provider: stage.provider.id, model: stage.model.id, contextLimit: n } });
            }}
          />
          {stage.error ? <Note ok={false}>{stage.error}</Note> : null}
        </Box>
      );
    }
    case "save":
      return <SaveStep client={client} choice={stage.choice} error={stage.error} onDone={onDone} onBack={() => setStage({ s: "provider" })} />;
  }
  })();
  return <Fragment key={stage.s}>{view}</Fragment>;
}

function SaveStep(p: { client: Commander; choice: LeadChoice; error?: string; onDone: (c: LeadChoice) => void; onBack: () => void }) {
  const [error, setError] = useState<string | undefined>(p.error);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    saveLead(p.client, p.choice).then(
      () => live && p.onDone(p.choice),
      (e: Error) => live && setError(e.message.includes("invalid args") ? `${e.message} (restart the daemon: oasis restart)` : e.message),
    );
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tries]);
  if (!error) return <Text dimColor>saving…</Text>;
  return (
    <Box flexDirection="column">
      <Note ok={false}>{error}</Note>
      <Pick
        items={["Try again", "Back"]}
        render={(t) => <Text>{t}</Text>}
        onSelect={(t) => (t === "Back" ? p.onBack() : (setError(undefined), setTries((n) => n + 1)))}
        onCancel={p.onBack}
      />
    </Box>
  );
}

interface AuthUi {
  lines: string[];
  prompt?: { p: AuthPrompt; resolve: (v: string) => void };
}

export function OAuthStep({ provider, onBack, onDone }: { provider: ProviderRow; onBack: () => void; onDone: () => void }) {
  const svc = useServices();
  const [ui, setUi] = useState<AuthUi>({ lines: [] });
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setUi({ lines: [] });
    setError(undefined);
    const say = (l: string) => setUi((u) => ({ ...u, lines: [...u.lines, l] }));
    signIn(
      svc.models,
      provider.id,
      {
        prompt: (p) =>
          new Promise<string>((resolve, reject) => {
            setUi((u) => ({ ...u, prompt: { p, resolve: (v) => (setUi((x) => ({ ...x, prompt: undefined })), resolve(v)) } }));
            // A prompt that the flow cancels (the browser callback won) goes away.
            p.signal?.addEventListener("abort", () => (setUi((x) => ({ ...x, prompt: undefined })), reject(new Error("cancelled"))));
          }),
        notify(e: AuthEvent) {
          if (e.type === "auth_url") say(`Open this URL if the browser did not open: ${e.url}${e.instructions ? ` (${e.instructions})` : ""}`);
          else if (e.type === "device_code") say(`Code ${e.userCode} at ${e.verificationUri}`);
          else say(e.message);
        },
      },
      { openUrl: (u) => svc.openUrl(u), signal: abort.signal },
    ).then(onDone, (e: Error) => !abort.signal.aborted && setError(e.message));
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const pr = ui.prompt;
  useInput((_i, k) => void (k.escape && !pr && !error && onBack()));
  return (
    <Box flexDirection="column">
      <Title>{provider.name}: browser sign-in ({provider.oauth?.name})</Title>
      {ui.lines.length === 0 && !error ? <Text dimColor>starting…</Text> : null}
      {ui.lines.map((l, i) => <Text key={i}>{l}</Text>)}
      {pr && pr.p.type === "select" ? (
        <Box flexDirection="column">
          <Text>{pr.p.message}</Text>
          <Pick items={pr.p.options} render={(o) => <Text>{o.label}</Text>} onSelect={(o) => pr.resolve(o.id)} />
        </Box>
      ) : pr ? (
        <TextField label={`${pr.p.message}`} hidden={pr.p.type === "secret" || pr.p.type === "manual_code"} onCancel={onBack} onSubmit={(v) => pr.resolve(v)} />
      ) : null}
      {error ? <Note ok={false}>{error}</Note> : null}
      {error ? (
        <Pick items={["Try again", "Back"]} render={(t) => <Text>{t}</Text>} onSelect={(t) => (t === "Back" ? onBack() : setAttempt((n) => n + 1))} onCancel={onBack} />
      ) : (
        <Hint>Finish in the browser. The token is stored in the Keychain and never shown.</Hint>
      )}
    </Box>
  );
}
