import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      // Ratchet, not target. Measured 2026-12-26: 75.43% statements, 56.96%
      // branches, 85.12% functions, 76.51% lines. Set just under those so
      // instrumentation variance stays green and a real drop fails CI.
      //
      // More than half of what's left is in the two extraction routes, whose
      // tests stop before Claude is called. Raise these as that changes.
      thresholds: {
        statements: 75,
        branches: 56,
        functions: 85,
        lines: 76,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
