import { defineConfig, devices } from "@playwright/test";

const MAINTENANCE_SERIAL_SPECS = [
  "**/p2r5-pr3-verify.spec.ts",
  "**/scheduler-maintenance.spec.ts",
];

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: MAINTENANCE_SERIAL_SPECS,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // These specs mutate the global scheduler maintenance switch (including
      // block_manual_triggers, which causes manual triggers to return 503).
      // Run them strictly serially (workers: 1) after chromium completes.
      // Pass --no-deps when running --project=maintenance-serial standalone.
      name: "maintenance-serial",
      testMatch: MAINTENANCE_SERIAL_SPECS,
      fullyParallel: false,
      workers: 1,
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
