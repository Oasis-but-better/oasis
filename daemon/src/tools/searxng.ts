// SearXNG setup helper. Returns commands only; the caller (`oasis setup`) runs them.
// Prefers Docker (or OrbStack, which provides `docker`); otherwise a Python venv under the Oasis home.
// Nothing here runs a process or touches the network.

import { join } from "node:path";

export interface SetupStep {
  /** One line for the user. */
  label: string;
  cmd: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface SearxngPlan {
  mode: "docker" | "venv";
  /** Written to `<dir>/settings.yml` before the first start. */
  settingsPath: string;
  settings: string;
  steps: SetupStep[];
  /** The command that starts SearXNG (the venv mode needs a long-running process; docker restarts itself). */
  start: SetupStep;
  url: string;
}

export const SEARXNG_PORT = 8888;

/** settings.yml: JSON output on, bound to loopback, no limiter (it is a private instance). */
export function searxngSettings(secretKey: string, port = SEARXNG_PORT): string {
  return [
    "use_default_settings: true",
    "server:",
    `  secret_key: "${secretKey}"`,
    '  bind_address: "127.0.0.1"',
    `  port: ${port}`,
    "  limiter: false",
    "  image_proxy: false",
    "search:",
    "  formats:",
    "    - html",
    "    - json",
    "",
  ].join("\n");
}

export function planSearxng(o: { oasisHome: string; hasDocker: boolean; secretKey: string; port?: number }): SearxngPlan {
  const port = o.port ?? SEARXNG_PORT;
  const dir = join(o.oasisHome, "searxng");
  const settingsPath = join(dir, "settings.yml");
  const settings = searxngSettings(o.secretKey, port);
  const url = `http://127.0.0.1:${port}`;
  if (o.hasDocker) {
    const start: SetupStep = {
      label: "Start SearXNG in Docker (restarts with Docker)",
      cmd: "docker",
      args: [
        "run", "-d", "--name", "oasis-searxng", "--restart", "unless-stopped",
        "-p", `127.0.0.1:${port}:${port}`,
        "-e", `SEARXNG_PORT=${port}`,
        "-v", `${dir}:/etc/searxng`,
        "docker.io/searxng/searxng:latest",
      ],
    };
    return {
      mode: "docker", settingsPath, settings, url, start,
      steps: [{ label: "Pull the SearXNG image", cmd: "docker", args: ["pull", "docker.io/searxng/searxng:latest"] }, start],
    };
  }
  const src = join(dir, "src");
  const venv = join(dir, "venv");
  const py = join(venv, "bin", "python");
  const start: SetupStep = {
    label: "Run SearXNG from the venv",
    cmd: py,
    args: ["-m", "searx.webapp"],
    cwd: src,
    env: { SEARXNG_SETTINGS_PATH: settingsPath },
  };
  return {
    mode: "venv", settingsPath, settings, url, start,
    steps: [
      { label: "Fetch the SearXNG source", cmd: "git", args: ["clone", "--depth", "1", "https://github.com/searxng/searxng", src] },
      { label: "Create a Python venv", cmd: "python3", args: ["-m", "venv", venv] },
      { label: "Install build tools", cmd: py, args: ["-m", "pip", "install", "-U", "pip", "setuptools", "wheel", "pyyaml", "msgspec", "typing_extensions"] },
      { label: "Install SearXNG", cmd: py, args: ["-m", "pip", "install", "--use-pep517", "--no-build-isolation", "-e", "."], cwd: src },
      start,
    ],
  };
}
