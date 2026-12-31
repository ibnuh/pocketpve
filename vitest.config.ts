import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Separate from vite.config.ts (whose root is web/) so server tests are found too.
export default defineConfig({
  test: {
    include: ["server/src/**/*.test.ts", "web/src/**/*.test.ts"],
    // More workers than a small machine has cores: much of the time goes into waiting for sockets,
    // shells and timeouts, and Vitest's own default is one less than the cores.
    maxWorkers: Math.max(8, availableParallelism() - 1),
    // A busy machine is not a failure. A test that hangs still ends here.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
