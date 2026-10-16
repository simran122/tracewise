import { defineConfig, devices } from "@playwright/test";

/** Browser tests against the real server and built dashboard, with a scripted fake Claude CLI. */
export default defineConfig({
  testDir: "test/e2e",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4319",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: {
    command: "npx vite build && npx tsx test/e2e/server.ts",
    url: "http://127.0.0.1:4319/",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
