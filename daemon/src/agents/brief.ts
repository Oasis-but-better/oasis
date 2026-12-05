// The brief an agent gets for a job: who it works for, what it may do, and how to answer.

import type { Message, Preapproved } from "../contract/index.ts";
import { DEFAULT_PREAPPROVED } from "../contract/index.ts";
import { AGENT_LABEL } from "../inbox/status.ts";

export interface BriefInput {
  workspaceName: string;
  folder: string;
  preapproved?: Preapproved | undefined;
}

/** Pre-approved actions as plain sentences. In M1 they are instructions only: each workspace's own agent settings enforce. */
export function preapprovedSentences(p: Preapproved = DEFAULT_PREAPPROVED): string[] {
  return [
    p.checks ? "You may run tests and builds." : "Do not run tests or builds without asking.",
    p.push_pr ? "You may push branches and open PRs." : "Do not push or open PRs without asking.",
    "Ask for anything else.",
  ];
}

export function rulesText(b: BriefInput): string {
  return [
    `You work for the owner of the workspace "${b.workspaceName}" (folder ${b.folder}). The owner reads on a phone and is not at the Mac.`,
    preapprovedSentences(b.preapproved).join(" "),
    "End with exactly one call: `reply` when the job is done, or `ask` when you need the owner. Attach evidence images. SWE work still puts evidence in the PR.",
    "Before your final call, follow the `oasis-reply` skill: plain words for a phone, outcome first, visuals over text. Attach images and standalone HTML pages (charts) from the workspace or the run's out folder. Do not wait for input at a terminal: nothing can answer.",
  ].join("\n\n");
}

/** The thread so far, owner and agent messages only. */
export function transcriptText(messages: readonly Pick<Message, "sender" | "agent" | "body">[], agentLabel: string): string {
  return messages
    .filter((m) => m.sender !== "system")
    .map((m) => `${m.sender === "owner" ? "Owner" : m.agent ? AGENT_LABEL[m.agent] : agentLabel}:\n${m.body.trim()}`)
    .join("\n\n");
}
