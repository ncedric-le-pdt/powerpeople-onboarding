import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tsconfigPaths from "vite-tsconfig-paths";

// Default environment is Node, matching Next's own Vitest guide
// (node_modules/next/dist/docs/01-app/02-guides/testing/vitest.md) and
// this project's preference for not forcing jsdom onto pure-logic and
// database/RPC tests that never touch the DOM. Component test files
// opt into jsdom individually via a `// @vitest-environment jsdom`
// docblock at the top of the file — see tests/components/*.test.tsx —
// rather than this config picking jsdom globally.
export default defineConfig({
  plugins: [tsconfigPaths(), react()],
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: [
      "node_modules/**",
      ".next/**",
      "tests/e2e/**",
      "supabase/**",
      "coverage/**",
      "playwright-report/**",
      "test-results/**",
    ],
    setupFiles: ["tests/setup/vitest.setup.ts"],
    testTimeout: 10_000,
    hookTimeout: 10_000,
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["lib/**", "components/**"],
      exclude: [
        "**/*.d.ts",
        "**/*.test.ts",
        "**/*.test.tsx",
        "lib/supabase/**",
        "lib/email/**",
      ],
      // Intentionally no thresholds yet — this ticket only builds the
      // infrastructure. Realistic coverage targets belong to whichever
      // ticket actually writes out the regression suite (5.12.2–5.12.5).
    },
  },
});
