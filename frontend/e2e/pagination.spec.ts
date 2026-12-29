import { expect, test, type APIResponse, type Page } from "@playwright/test";

import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(ADMIN_USERNAME);
  await page.locator('input[type="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

function definition(command: string) {
  return {
    nodes: [
      { id: "job", display_name: "Job", operator: "bash", config: { command } },
    ],
    edges: [],
  };
}

async function seedTask(
  page: Page,
  name: string,
  command: string,
  folderId: number,
): Promise<number> {
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name, concurrency: 2, folder_id: folderId },
    }),
  );
  await json(
    await page.request.post(`/api/dags/${created.id}/versions`, {
      data: { definition: definition(command) },
    }),
  );
  return created.id as number;
}

async function triggerAndWait(page: Page, dagId: number, wanted: string) {
  const triggered = await json(
    await page.request.post(`/api/dags/${dagId}/trigger`, { data: {} }),
  );
  await expect
    .poll(
      async () => {
        const body = await (await page.request.get(`/api/runs/${triggered.id}`)).json();
        return body.status;
      },
      { timeout: 60_000 },
    )
    .toBe(wanted);
}

async function expectPager(page: Page, text: string) {
  const pager = page.locator('[data-testid="list-pager"]:visible');
  await expect(pager).toHaveCount(1);
  await expect(pager).toContainText(text);
}

test("dashboard health filter and folder task list paginate long lists", async ({ page }) => {
  test.setTimeout(180_000);
  // 768px gives the dashboard's dynamic task matrix five rows, matching the
  // pager assertions below; a taller viewport intentionally shows more.
  await page.setViewportSize({ width: 1280, height: 768 });
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folder = await json(
    await page.request.post("/api/folders", { data: { name: `E2E pagination folder ${suffix}` } }),
  );
  const folderId = folder.id as number;

  const never = Array.from({ length: 9 }, (_value, index) =>
    `E2E page ${String(index + 1).padStart(2, "0")} ${suffix}`,
  );
  for (const name of never) await seedTask(page, name, "true", folderId);
  const successName = `E2E page 10 success ${suffix}`;
  const failedName = `E2E page 11 failed ${suffix}`;
  const extraName = `E2E page 12 ${suffix}`;
  const successDag = await seedTask(page, successName, "true", folderId);
  const failedDag = await seedTask(page, failedName, "exit 7", folderId);
  await seedTask(page, extraName, "true", folderId);
  await triggerAndWait(page, successDag, "success");
  await triggerAndWait(page, failedDag, "failed");

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await chooseSelect(page.getByLabel("Folder filter"), String(folderId));
  await expectPager(page, "1-5 of 12");

  // Failures come first, then the successful run, then tasks that never ran.
  await expect(page.getByTestId("dashboard-task").first()).toContainText(failedName);
  const rows = page.getByTestId("dashboard-task");
  await expect(rows.filter({ hasText: successName })).toBeVisible();
  await expect(rows.filter({ hasText: never[2] })).toBeVisible();
  await expect(rows.filter({ hasText: never[3] })).toHaveCount(0);

  await page.getByRole("button", { name: "Page 2" }).click();
  await expectPager(page, "6-10 of 12");
  await expect(rows.filter({ hasText: never[5] })).toBeVisible();
  await page.getByRole("button", { name: "Page 3" }).click();
  await expectPager(page, "11-12 of 12");
  await expect(rows.filter({ hasText: never[8] })).toBeVisible();
  await expect(rows.filter({ hasText: extraName })).toBeVisible();

  // The quick filter narrows the matrix and returns to page one.
  await page.getByRole("group", { name: "Task health filter" }).getByRole("button", { name: /Issues/ }).click();
  await expectPager(page, "1-1 of 1");
  await expect(rows.filter({ hasText: failedName })).toBeVisible();
  await expect(rows.filter({ hasText: successName })).toHaveCount(0);

  await page.getByRole("group", { name: "Task health filter" }).getByRole("button", { name: /Healthy/ }).click();
  await expectPager(page, "1-5 of 11");
  await expect(rows.first()).toContainText(successName);

  await page.getByRole("group", { name: "Task health filter" }).getByRole("button", { name: /^All/ }).click();
  await page.getByLabel("Search tasks").fill(failedName);
  await expectPager(page, "1-1 of 1");
  await expect(rows.filter({ hasText: failedName })).toBeVisible();

  // The folder view keeps the same 12 tasks on two pages.
  await page.goto(`/tasks?folder=${folderId}`);
  await expect(page.getByRole("heading", { name: new RegExp(`E2E pagination folder ${suffix}`) })).toBeVisible();
  await expectPager(page, "1-10 of 12");
  await page.getByRole("button", { name: "Page 2" }).click();
  await expectPager(page, "11-12 of 12");
  await expect(page.getByTestId("folder-task-list").getByRole("link")).toHaveCount(2);
});

test("admin and connections lists search and paginate", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);

  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  for (let index = 1; index <= 11; index += 1) {
    const tail = String(index).padStart(2, "0");
    await json(
      await page.request.post("/api/local-users", {
        data: { username: `e2e-page-${suffix}-u${tail}`, password: "secret123", is_global_admin: false },
      }),
    );
    await json(
      await page.request.post("/api/teams", { data: { name: `e2e page ${suffix} team ${tail}` } }),
    );
    await json(
      await page.request.post("/api/roles", {
        data: { name: `e2e page ${suffix} role ${tail}`, permissions: ["task.view"] },
      }),
    );
    await json(
      await page.request.post("/api/folders", { data: { name: `e2e page ${suffix} folder ${tail}` } }),
    );
    await json(
      await page.request.post("/api/service-accounts", {
        data: { name: `e2e page ${suffix} client ${tail}`, dag_ids: [] },
      }),
    );
    await json(
      await page.request.post("/api/data-sources", {
        data: {
          name: `e2e page ${suffix} source ${tail}`,
          jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
          driver: "postgresql",
          username: "orchestrator",
          password: "change-me",
        },
      }),
    );
  }

  for (let index = 12; index <= 16; index += 1) {
    const tail = String(index).padStart(2, "0");
    await json(
      await page.request.post("/api/data-sources", {
        data: {
          name: `e2e page ${suffix} source ${tail}`,
          jdbc_url: "jdbc:postgresql://postgres:5432/orchestrator",
          driver: "postgresql",
          username: "orchestrator",
          password: "change-me",
        },
      }),
    );
  }

  await page.goto("/admin");
  await page.getByRole("tab", { name: "Users" }).click();
  await page.getByLabel("Search users").fill(`e2e-page-${suffix}-u`);
  await expectPager(page, "1-10 of 11");
  await page.getByRole("button", { name: "Page 2" }).click();
  await expectPager(page, "11-11 of 11");
  await expect(page.getByText(`e2e-page-${suffix}-u11`)).toBeVisible();

  await page.getByRole("tab", { name: "Teams" }).click();
  await page.getByLabel("Search teams").fill(`e2e page ${suffix} team`);
  await expectPager(page, "1-10 of 11");

  await page.getByRole("tab", { name: "Roles" }).click();
  await page.getByLabel("Search roles").fill(`e2e page ${suffix} role`);
  await expectPager(page, "1-10 of 11");

  await page.getByRole("tab", { name: "Folders" }).click();
  await page.getByLabel("Search folders").fill(`e2e page ${suffix} folder`);
  await expectPager(page, "1-10 of 11");

  await page.getByRole("tab", { name: "API Clients" }).click();
  await page.getByLabel("Search service accounts").fill(`e2e page ${suffix} client`);
  await expectPager(page, "1-10 of 11");

  await page.goto("/connections");
  await page.getByTestId("connections-filter-bar").getByLabel("Type filter").click();
  await page.locator('[role="option"][data-value="sources"]').click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByLabel("Search connections").fill(`e2e page ${suffix} source`);
  await expectPager(page, "1-15 of 16");
  await page.getByRole("button", { name: "Page 2" }).click();
  await expectPager(page, "16-16 of 16");
});
