import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      // Ratchet, not target. Measured 2026-12-27: 83.55% statements, 66.13%
      // branches, 90.62% functions, 84.73% lines. Set just under those so
      // instrumentation variance stays green and a real drop fails CI.
      //
      // About two thirds of what's left is in the two extraction routes, whose
      // tests never get an answer back from Claude. Raise these as that changes.
      thresholds: {
        statements: 83,
        branches: 65,
        functions: 90,
        lines: 84,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
