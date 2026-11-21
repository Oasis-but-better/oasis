// A pi-ai compatible fake provider that replays recorded assistant responses.
//
// It wraps pi-ai's own `fauxProvider` (see node_modules/@earendil-works/pi-ai/dist/providers/faux.d.ts).
// A recording is a JSON array of responses; each response is one model call, consumed in order.
// Use it with an explicit Models collection:
//
//   const fake = createFakeProvider(loadRecording("fixtures/lead-turn.json"));
//   const models = createModels();
//   models.setProvider(fake.provider);
//   models.stream(fake.getModel(), context);   // replays response 1, then 2, ...
//
// Once the recording runs out, pi-ai's faux provider returns an error message; assert on
// `fake.getPendingResponseCount()` to check that every recorded response was used.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall,
  type FauxContentBlock, type FauxProviderHandle, type StopReason,
} from "@earendil-works/pi-ai";

export type RecordedBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "toolCall"; id?: string; name: string; arguments: Record<string, never> | Record<string, unknown> };

export interface RecordedResponse {
  content: RecordedBlock[];
  stopReason?: StopReason;
  errorMessage?: string;
}

const here = dirname(fileURLToPath(import.meta.url));

/** Read a recording. Relative paths resolve against src/testing/. */
export function loadRecording(path: string): RecordedResponse[] {
  return JSON.parse(readFileSync(resolve(here, path), "utf8")) as RecordedResponse[];
}

function toBlock(b: RecordedBlock): FauxContentBlock {
  switch (b.type) {
    case "text": return fauxText(b.text);
    case "thinking": return fauxThinking(b.text);
    case "toolCall": return fauxToolCall(b.name, b.arguments as never, b.id ? { id: b.id } : undefined);
  }
}

export function createFakeProvider(recording: RecordedResponse[]): FauxProviderHandle {
  const handle = fauxProvider({ models: [{ id: "fake-lead", reasoning: true, contextWindow: 200_000 }] });
  handle.setResponses(
    recording.map((r) =>
      fauxAssistantMessage(r.content.map(toBlock), { stopReason: r.stopReason, errorMessage: r.errorMessage }),
    ),
  );
  return handle;
}
