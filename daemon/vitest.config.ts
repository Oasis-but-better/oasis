import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// 16 GB machine, other agents run at the same time: one fork, no file parallelism.
export default defineConfig({
  test: {
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    watch: false,
    // Git-backed tests take ~1 s alone, but over 5 s (the default) while a worker's xcodebuild runs: the flaky FAILs.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ["src/**/*.test.{ts,tsx}"],
    // Never the real home: ~/.agents/skills on the build Mac would change what the runtimes are given.
    env: { OASIS_USER_HOME: join(tmpdir(), "oasis-vitest-home"), OASIS_SKILLS_DIR: join(tmpdir(), "oasis-vitest-skills") },
  },
});
