import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Separate from vite.config.ts (whose root is web/) so server tests are found too.
export default defineConfig({
  test: {
    include: ["server/src/**/*.test.ts", "web/src/**/*.test.ts"],
    // Vitest's own default is one less than the cores: a single worker on a small CI runner, which
    // then sits out every wait of the tests that talk to real sockets and shells.
    maxWorkers: Math.max(4, availableParallelism() - 1),
    // A busy machine is not a failure. A test that hangs still ends here.
    testTimeout: 20_000,
  },
});
