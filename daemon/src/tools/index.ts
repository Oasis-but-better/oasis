// Stream D: the lead agent's tools. `createLeadTools` builds the registry that `LeadAgent` takes as `tools`.

import type { LeadTool } from "../core/index.ts";
import { createBashTool, type BashDeps } from "./bash.ts";
import { BrowserTabs, createBrowserTools, type BrowserLauncher } from "./browser.ts";
import { createOasisTools, type OasisDeps } from "./oasis.ts";
import { globTool, grepTool, readTool } from "./repo.ts";
import { createWebFetchTool, createWebSearchTool, type WebDeps } from "./web.ts";

export * from "./bash.ts";
export * from "./browser.ts";
export * from "./oasis.ts";
export * from "./repo.ts";
export * from "./scope.ts";
export * from "./searxng.ts";
export * from "./web.ts";
export * from "./workerService.ts";

export interface LeadToolsDeps extends OasisDeps {
  bash?: BashDeps;
  web?: WebDeps;
  /** The dedicated Chrome. Omit to leave the browser tools out. */
  browser?: BrowserLauncher;
}

export interface LeadTools {
  tools: LeadTool[];
  /** Close a workspace's browser tab: call when its turn ends. */
  closeTurn(workspace: string): Promise<void>;
  closeBrowser(): Promise<void>;
}

export function createLeadTools(deps: LeadToolsDeps): LeadTools {
  const tabs = deps.browser ? new BrowserTabs(deps.browser) : undefined;
  const tools: LeadTool[] = [
    readTool, globTool, grepTool, createBashTool(deps.bash),
    ...createOasisTools(deps),
    createWebSearchTool(deps.web), createWebFetchTool(deps.web),
    ...(tabs ? createBrowserTools(tabs) : []),
  ];
  return {
    tools,
    closeTurn: (w) => tabs?.closeTurn(w) ?? Promise.resolve(),
    closeBrowser: () => tabs?.closeAll() ?? Promise.resolve(),
  };
}
