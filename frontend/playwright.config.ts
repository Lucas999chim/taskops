import { defineConfig, devices } from "@playwright/test";

const SERIAL_SPECS = [
  "**/toast-and-navigation-polish.spec.ts",
  "**/scheduler-maintenance.spec.ts",
  // Creates admin and global-variable fixtures on the shared Postgres database.
  // Run it after the fully parallel chromium tests so specs asserting exact
  // visible-variable counts never observe its in-flight fixtures.
  "**/table-actions-menu.spec.ts",
  // Toggles the global `show_builtin_examples` setting on the shared Postgres
  // database, so it must run serially in `maintenance-serial` instead of racing
  // parallel `chromium` shards.
  "**/builtin-examples.spec.ts",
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
      // and admin/global-variable fixtures). Locally they run strictly serially
      // (workers: 1) after chromium completes through the project dependency.
      // CI runs this project as a standalone parallel job against its own
      // stack with --no-deps, so it never shares a database with chromium.
      // The chromium project can be sharded with --shard=N/3; local
      // `npm run e2e` still runs both projects in dependency order.
      name: "maintenance-serial",
      testMatch: SERIAL_SPECS,
      fullyParallel: false,
      workers: 1,
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
