import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      // Ratchet, not target. Measured 2026-12-01: 65.97% statements, 48.68%
      // branches, 78.94% functions, 66.66% lines. Set just under those so
      // instrumentation variance stays green and a real drop fails CI.
      //
      // The low numbers are honest and concentrated: claude.ts sits at 19.8%
      // and claude-stream.ts at 53.8%, because both suites mock the SDK, so
      // the request-building and streaming paths are exercised far less than
      // the pure logic around them. Raise these as that changes.
      thresholds: {
        statements: 65,
        branches: 48,
        functions: 78,
        lines: 66,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
