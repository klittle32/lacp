import { defineConfig } from "vitest/config"

// The spike's own suite. `npm test` does not run it: `npx vitest run --config spike/durable/vitest.config.ts`.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000
  }
})
