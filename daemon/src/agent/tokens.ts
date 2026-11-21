// Token estimate used for the context ring and the compaction triggers.
// Deterministic (about 4 characters per token) so it can be rebuilt from the log.

import type { Message } from "@earendil-works/pi-ai";

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function textOf(content: string | { type: string; text?: string }[]): string {
  return typeof content === "string" ? content : content.map((c) => c.text ?? "").join("");
}

export function estimateMessageTokens(m: Message): number {
  switch (m.role) {
    case "system":
      return estimateTextTokens(textOf(m.content) + JSON.stringify(m.toolsAdded ?? []));
    case "user":
    case "toolResult":
      return estimateTextTokens(textOf(m.content));
    case "assistant":
      return estimateTextTokens(
        m.content
          .map((c) => (c.type === "text" ? c.text : c.type === "thinking" ? c.thinking : c.name + JSON.stringify(c.arguments)))
          .join(""),
      );
  }
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  return messages.reduce((n, m) => n + estimateMessageTokens(m), 0);
}
