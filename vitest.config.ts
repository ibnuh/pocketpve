import { defineConfig } from "vitest/config";

// Separate from vite.config.ts (whose root is web/) so server tests are found too.
export default defineConfig({
  test: {
    include: ["server/src/**/*.test.ts", "web/src/**/*.test.ts"],
  },
});
