import { defineConfig, devices } from "@playwright/test";

const SERIAL_SPECS = [
  "**/p2r5-pr3-verify.spec.ts",
  "**/scheduler-maintenance.spec.ts",
  // Creates admin and global-variable fixtures on the shared Postgres database.
  // Run it after the fully parallel chromium tests so specs asserting exact
  // visible-variable counts never observe its in-flight fixtures.
  "**/table-actions-menu.spec.ts",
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
      testIgnore: SERIAL_SPECS,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // These specs mutate shared global state (scheduler maintenance switches
      // and admin/global-variable fixtures). Run them strictly serially
      // (workers: 1) after chromium completes. Pass --no-deps when running
      // --project=maintenance-serial standalone.
      name: "maintenance-serial",
      testMatch: SERIAL_SPECS,
      fullyParallel: false,
      workers: 1,
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
