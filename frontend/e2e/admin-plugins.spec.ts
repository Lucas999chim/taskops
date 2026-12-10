import { expect, test, type Page } from "@playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

const PLUGINS_DIR =
  process.env.E2E_PLUGINS_DIR ?? path.resolve(process.cwd(), "..", "plugins");
const BROKEN_PLUGIN = path.join(PLUGINS_DIR, "e2e_broken_plugin.py");
const TEMP_PLUGIN = path.join(PLUGINS_DIR, "e2e_temp_plugin.py");

const TEMP_SOURCE = `MANIFEST = {
    "id": "e2e_temp_operator",
    "label": "E2E Temp Operator",
    "category": "Examples",
    "description": "Added by the admin plugins end-to-end test.",
    "kind": "standard",
}


def run(params, ctx):
    return {"status": "ok"}
`;

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("admin plugins lists loaded files and error cards, then reloads the catalog", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await mkdir(PLUGINS_DIR, { recursive: true });
  await writeFile(BROKEN_PLUGIN, "def broken(:\n    pass\n", "utf8");

  try {
    await signIn(page);

    const taskName = `E2E admin plugins ${Date.now()}`;
    const created = await page.request.post("/api/dags", {
      data: { name: taskName, concurrency: 1 },
    });
    expect(created.status()).toBe(201);
    const dagId = (await created.json()).id as number;

    // Fill the 30-second catalog cache before the new plugin exists.
    await page.goto(`/tasks/${dagId}/design`);
    const palette = page.getByTestId("operator-palette");
    await expect(palette).toBeVisible();
    await expect(
      page.getByTestId("operator-palette-item-e2e_temp_operator"),
    ).toHaveCount(0);

    await writeFile(TEMP_PLUGIN, TEMP_SOURCE, "utf8");

    // Client-side navigation keeps the module-level catalog cache alive.
    await page.getByRole("link", { name: "Admin", exact: true }).click();
    await expect(page).toHaveURL(/\/admin/);
    await page.getByRole("tab", { name: "Plugins" }).click();

    await expect(
      page.getByRole("heading", { name: "Custom operator plugins" }),
    ).toBeVisible();

    const loaded = page.getByTestId("admin-plugins-loaded");
    await expect(loaded).toContainText("example_echo");
    await expect(loaded).toContainText("Example Echo");
    await expect(loaded).toContainText("example_echo.py");

    const brokenCard = page.getByTestId("plugin-error-card").filter({
      hasText: "e2e_broken_plugin.py",
    });
    await expect(brokenCard).toBeVisible();

    await page.getByTestId("admin-plugins-reload").click();
    await expect(loaded).toContainText("e2e_temp_operator");
    await expect(loaded).toContainText("E2E Temp Operator");

    // The read-only viewer fetches the exact loaded file and never edits it.
    const exampleRow = loaded.getByRole("row").filter({ hasText: "example_echo" });
    await exampleRow.getByRole("button", { name: "View code" }).click();
    const sourceDialog = page.getByRole("dialog");
    await expect(sourceDialog).toContainText("Read-only");
    await expect(sourceDialog.getByTestId("plugin-source-code")).toContainText("MANIFEST");
    await sourceDialog.getByTestId("plugin-source-close").click();
    await expect(sourceDialog).toBeHidden();

    await rm(BROKEN_PLUGIN, { force: true });
    await page.getByTestId("admin-plugins-reload").click();
    await expect(page.getByTestId("plugin-error-card")).toHaveCount(0);

    // The reload cleared the browser cache, so Design sees the operator now.
    await page.getByRole("link", { name: "Tasks", exact: true }).click();
    await page.getByLabel("Filter tasks").fill(taskName);
    await page.getByRole("link", { name: taskName }).click();
    await page.getByRole("tab", { name: "Design" }).click();
    await expect(
      page.getByTestId("operator-palette-item-e2e_temp_operator"),
    ).toBeVisible();
  } finally {
    await rm(BROKEN_PLUGIN, { force: true });
    await rm(TEMP_PLUGIN, { force: true });
    await page.request
      .post("/api/admin/plugins/reload")
      .catch(() => undefined);
  }
});
