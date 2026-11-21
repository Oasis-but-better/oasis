import { defineConfig } from "vitest/config";

// 16 GB machine, other agents run at the same time: one fork, no file parallelism.
export default defineConfig({
  test: {
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    watch: false,
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
