import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: [
        "packages/core/src/**/*.ts",
        "packages/api/src/**/*.ts",
        "packages/cli/src/**/*.ts",
        "packages/web/src/lib/**/*.ts",
      ],
      exclude: ["**/*.d.ts", "**/index.ts", "packages/api/src/start.ts"],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85,
      },
    },
  },
});
