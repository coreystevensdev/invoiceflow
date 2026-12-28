import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      // Ratchet, not target. Measured 2026-12-28: 87.31% statements, 74.30%
      // branches, 90.62% functions, 89.50% lines. Set just under those so
      // instrumentation variance stays green and a real drop fails CI.
      thresholds: {
        statements: 87,
        branches: 73,
        functions: 90,
        lines: 89,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
