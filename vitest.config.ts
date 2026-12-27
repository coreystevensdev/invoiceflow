import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      // Ratchet, not target. Measured 2026-12-26: 78.66% statements, 60.74%
      // branches, 87.4% functions, 79.72% lines. Set just under those so
      // instrumentation variance stays green and a real drop fails CI.
      //
      // More than half of what's left is in the two extraction routes, whose
      // tests stop before Claude is called. Raise these as that changes.
      thresholds: {
        statements: 78,
        branches: 60,
        functions: 87,
        lines: 79,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
