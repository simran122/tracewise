import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Two workers, not one per core: the suite shares this Mac with your other work.
    maxWorkers: 2,
    projects: [
      {
        test: {
          name: "server",
          include: ["test/**/*.test.ts"],
          // Real-database tests run once, in their own project with container start-up timeouts.
          exclude: [...configDefaults.exclude, "test/databases/**"],
          testTimeout: 15000,
          environment: "node",
          restoreMocks: true,
        },
      },
      {
        // Real databases in Docker (testcontainers): `npm run test:databases`.
        test: {
          name: "databases",
          include: ["test/databases/**/*.test.ts"],
          environment: "node",
          testTimeout: 60_000,
          hookTimeout: 180_000,
          restoreMocks: true,
        },
      },
      {
        // Same compilation as the shipped build (React Compiler), so tests see what you see.
        plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
        test: {
          name: "web",
          include: ["src/web/**/*.test.tsx", "src/web/**/*.test.ts"],
          environment: "jsdom",
          setupFiles: ["src/web/test/setup.ts"],
          css: false,
          restoreMocks: true,
        },
      },
    ],
  },
});
