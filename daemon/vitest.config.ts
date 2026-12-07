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
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ["src/**/*.test.{ts,tsx}"],
    // Never the real home.
    env: { OASIS_USER_HOME: join(tmpdir(), "oasis-vitest-home") },
  },
});
