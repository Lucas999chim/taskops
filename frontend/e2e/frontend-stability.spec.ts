import { expect, test, type APIResponse, type Page } from "@playwright/test";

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

async function createFolder(page: Page, name: string): Promise<{ id: number; name: string }> {
  return json(await page.request.post("/api/folders", { data: { name } }));
}

async function createTask(page: Page, name: string): Promise<{ id: number; name: string }> {
  const created = await json(
    await page.request.post("/api/dags", { data: { name, concurrency: 1 } }),
  );
  return { id: created.id as number, name };
}

async function setConnectionTypes(page: Page, values: string[]) {
  const bar = page.getByTestId("connections-filter-bar");
  await bar.getByLabel("Type filter").click();
  const popover = page.getByTestId("facet-popover");
  await expect(popover).toBeVisible();
  await popover.getByRole("button", { name: "Clear", exact: true }).click();
  for (const value of values) {
    await page.locator(`[role="option"][data-value="${value}"]`).click();
  }
  await popover.getByRole("button", { name: "Done", exact: true }).click();
  await expect(popover).toHaveCount(0);
}

test("audit filters keep visible rows without blur and ignore stale responses", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const slowName = `E2E audit slow ${stamp}`;
  const fastName = `E2E audit fast ${stamp}`;
  await createFolder(page, slowName);
  await createFolder(page, fastName);

  await page.goto("/admin?tab=audit");
  await expect(page.getByRole("tab", { name: "Audit Log" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("heading", { name: "Audit", exact: true })).toHaveCount(0);
  const search = page.getByLabel("Search audit entries");
  await search.fill(slowName);
  const table = page.locator("table").first();
  const tableBox = table.locator("xpath=../..");
  const rowWith = (text: string) =>
    page.locator("table tbody tr").filter({ hasText: text });
  await expect(rowWith(slowName)).toBeVisible({
    timeout: 15_000,
  });

  const nextKeyword = `no-match-${stamp}`;
  let releaseNextQuery: (() => void) | undefined;
  const nextQueryGate = new Promise<void>((resolve) => {
    releaseNextQuery = resolve;
  });

  await page.route("**/api/audits**", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const query = new URL(route.request().url()).searchParams.get("q") ?? "";
    // Hold the new query's response until the loading-state assertions finish so
    // slow workers can never race a fixed time delay.
    if (query === nextKeyword) await nextQueryGate;
    try {
      await route.continue();
    } catch {
      // The component's AbortController may cancel the stale request first.
    }
  });

  const nextQueryRequested = page.waitForRequest(
    (request) => {
      if (!request.url().includes("/api/audits")) return false;
      return new URL(request.url()).searchParams.get("q") === nextKeyword;
    },
    { timeout: 10_000 },
  );
  await search.fill(nextKeyword);
  await nextQueryRequested;

  // The previous row and the table stay on screen while the new query loads.
  try {
    await expect(rowWith(slowName)).toBeVisible();
    await expect(page.locator('[data-testid="table-skeleton-row"]')).toHaveCount(0);
    await expect(tableBox).toHaveAttribute("aria-busy", "true");
    await expect(tableBox.locator('[class*="backdrop-blur"]')).toHaveCount(0);
    await expect(page.getByTestId("table-loading-bar")).toBeVisible({ timeout: 3_000 });
  } finally {
    releaseNextQuery?.();
  }

  await expect(page.getByText("No audit entries match these filters")).toBeVisible({
    timeout: 10_000,
  });
  await expect(rowWith(slowName)).toHaveCount(0);
  await expect(page.getByTestId("table-loading-bar")).toHaveCount(0);

  // Rapid changes: a slow earlier query must never overwrite the newest one.
  let markSlowHandlerSettled: () => void = () => undefined;
  const slowHandlerSettled = new Promise<void>((resolve) => {
    markSlowHandlerSettled = resolve;
  });
  await page.unroute("**/api/audits**");
  await page.route("**/api/audits**", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const query = new URL(route.request().url()).searchParams.get("q") ?? "";
    if (query === slowName) {
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
    try {
      await route.continue();
    } catch {
      // Aborted by the newer request.
    } finally {
      if (query === slowName) markSlowHandlerSettled();
    }
  });
  const slowRequestSeen = page.waitForRequest(
    (request) => {
      if (!request.url().includes("/api/audits")) return false;
      return new URL(request.url()).searchParams.get("q") === slowName;
    },
    { timeout: 5_000 },
  );
  await search.fill(slowName);
  await slowRequestSeen;
  await search.fill(fastName);
  await expect(rowWith(fastName)).toBeVisible({
    timeout: 15_000,
  });
  // Let the delayed stale handler settle (its request may already be aborted)
  // and flush the render before asserting it was discarded for the newer query.
  await slowHandlerSettled;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  await expect(rowWith(fastName)).toBeVisible();
  await expect(rowWith(slowName)).toHaveCount(0);
  await expect(page.locator('[data-testid="table-skeleton-row"]')).toHaveCount(0);
});

test("admin and connections tabs stay mounted with URL history and no RSC refresh", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const rscRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.searchParams.has("_rsc") &&
      (url.pathname === "/admin" || url.pathname === "/connections") &&
      url.searchParams.has("tab")
    ) {
      rscRequests.push(request.url());
    }
  });

  await page.goto("/admin?tab=users");
  await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible();
  const usersPanel = page.locator('[data-tab-key="users"]');
  await expect(usersPanel).toBeVisible();
  await expect(usersPanel.locator("table").first()).toBeVisible({ timeout: 20_000 });
  await expect(usersPanel.locator('[data-loading="true"]')).toHaveCount(0, {
    timeout: 15_000,
  });
  await usersPanel.evaluate((element) => {
    (element as HTMLElement).dataset.e2eProbe = "users-original";
  });
  rscRequests.length = 0;

  await page.getByRole("tab", { name: "Teams" }).click();
  await expect(page).toHaveURL(/\/admin\?tab=teams$/);
  const teamsPanel = page.locator('[data-tab-key="teams"]');
  await expect(teamsPanel).toBeVisible();
  await expect(teamsPanel.locator("table").first()).toBeVisible({ timeout: 20_000 });
  await expect(teamsPanel.locator('[data-loading="true"]')).toHaveCount(0, {
    timeout: 15_000,
  });
  await expect(usersPanel).toBeHidden();
  await expect(usersPanel).toHaveAttribute("aria-hidden", "true");
  await expect(usersPanel).toHaveAttribute("data-e2e-probe", "users-original");
  await expect(teamsPanel.locator('[data-testid="table-skeleton-row"]')).toHaveCount(0);

  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(page).toHaveURL(/\/admin\?tab=roles$/);
  const rolesPanel = page.locator('[data-tab-key="roles"]');
  await expect(rolesPanel.locator("table").first()).toBeVisible({ timeout: 20_000 });
  await expect(teamsPanel).toBeHidden();

  // Browser back/forward restores the previous visited tab without fetching a
  // server payload or remounting the panel.
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\?tab=teams$/);
  await expect(page.getByRole("tab", { name: "Teams" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(teamsPanel).toBeVisible();
  await expect(teamsPanel.locator('[data-loading="true"]')).toHaveCount(0);
  await expect(teamsPanel.locator('[data-testid="table-skeleton-row"]')).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(/\/admin\?tab=roles$/);
  await expect(page.getByRole("tab", { name: "Roles" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(rolesPanel).toBeVisible();

  await page.getByRole("tab", { name: "Users" }).click();
  await expect(page).toHaveURL(/\/admin\?tab=users$/);
  await expect(usersPanel).toBeVisible();
  await expect(usersPanel).toHaveAttribute("data-e2e-probe", "users-original");
  await expect(usersPanel.locator('[class*="backdrop-blur"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="table-skeleton-row"]:visible')).toHaveCount(0);
  expect(rscRequests).toEqual([]);

  // Connections uses the same keep-mounted contract.
  await page.goto("/connections?tab=sources");
  await expect(page.getByRole("heading", { name: "Connections" })).toBeVisible();
  const table = page.locator("table").first();
  await expect(table).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-loading="true"]')).toHaveCount(0, {
    timeout: 15_000,
  });
  const connBar = page.getByTestId("connections-filter-bar");
  const connPill = connBar.getByLabel("Type filter");
  await expect(connPill).toContainText("Data sources");
  await expect(page.getByTestId("active-filter-chips")).toContainText("Type: Data sources");
  await table.evaluate((element) => {
    (element as HTMLElement).dataset.e2eProbe = "unified-table";
  });
  rscRequests.length = 0;

  const connectionsHistoryBefore = await page.evaluate(() => window.history.length);
  await setConnectionTypes(page, ["hosts"]);
  await expect(page).toHaveURL(/\/connections\?type=hosts$/);
  await expect(connPill).toContainText("Hosts");
  await expect(table).toHaveAttribute("data-e2e-probe", "unified-table");

  await setConnectionTypes(page, ["http"]);
  await expect(page).toHaveURL(/\/connections\?type=http$/);
  await expect(connPill).toContainText("HTTP");
  await expect(table).toHaveAttribute("data-e2e-probe", "unified-table");
  await expect(page.locator('[data-testid="table-skeleton-row"]')).toHaveCount(0);
  // Type filter updates replace the URL entry instead of stacking history.
  expect(await page.evaluate(() => window.history.length)).toBe(connectionsHistoryBefore);

  await setConnectionTypes(page, ["sources"]);
  await expect(page).toHaveURL(/\/connections\?type=sources$/);
  await expect(connPill).toContainText("Data sources");
  await expect(table).toHaveAttribute("data-e2e-probe", "unified-table");
  await expect(page.locator('[data-testid="table-skeleton-row"]:visible')).toHaveCount(0);
  expect(await page.evaluate(() => window.history.length)).toBe(connectionsHistoryBefore);
  expect(rscRequests).toEqual([]);
});

test("task explorer stays mounted across routes and stale task switches reset tabs", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folderName = `E2E persist folder ${stamp}`;
  const folder = await createFolder(page, folderName);
  const first = await createTask(page, `E2E persist first ${stamp}`);
  const second = await createTask(page, `E2E persist second ${stamp}`);

  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  const explorer = page.locator('aside[aria-label="Task explorer"]');
  await expect(explorer).toBeVisible();
  await explorer.evaluate((element) => {
    (element as HTMLElement).dataset.e2eExplorer = "persistent";
  });
  await explorer.getByRole("button", { name: `Collapse ${folderName}` }).click();
  await expect(explorer.getByRole("button", { name: `Expand ${folderName}` })).toHaveAttribute(
    "aria-expanded",
    "false",
  );

  await explorer.getByRole("link", { name: first.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${first.id}$`));
  await expect(page.getByRole("heading", { name: first.name, exact: true })).toBeVisible();
  await expect(explorer).toHaveAttribute("data-e2e-explorer", "persistent");
  await expect(explorer.getByRole("button", { name: `Expand ${folderName}` })).toHaveAttribute(
    "aria-expanded",
    "false",
  );

  // History is mounted on first visit and kept alive when switching to Run.
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${first.id}\\?tab=history$`));
  const firstHistory = page.locator('[data-workspace-tab="history"]');
  await expect(firstHistory).toBeVisible();
  await expect(firstHistory.getByText("No runs yet")).toBeVisible({ timeout: 15_000 });
  await firstHistory.evaluate((element) => {
    (element as HTMLElement).dataset.e2eHistory = "first";
  });
  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${first.id}\\?tab=run$`));
  await expect(firstHistory).toBeHidden();
  await expect(firstHistory).toHaveAttribute("aria-hidden", "true");
  await expect(firstHistory).toHaveAttribute("data-e2e-history", "first");
  await page.getByRole("tab", { name: "History" }).click();
  await expect(firstHistory).toBeVisible();
  await expect(firstHistory).toHaveAttribute("data-e2e-history", "first");
  await expect(page.locator('[data-workspace-tab="history"]')).toHaveCount(1);
  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${first.id}\\?tab=run$`));

  // Delay the next task detail so the old screen stays visible with a late bar.
  await page.route(`**/api/dags/${second.id}`, async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    try {
      await route.continue();
    } catch {
      // Aborted if the test navigates away first.
    }
  });
  await explorer.getByRole("link", { name: second.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${second.id}$`));
  await expect(page.getByRole("heading", { name: first.name, exact: true })).toBeVisible();
  await expect(page.locator('.task-workspace-pane [data-slot="skeleton"]')).toHaveCount(0);
  await expect(page.getByTestId("task-workspace-loading-bar")).toBeVisible({
    timeout: 3_000,
  });
  await expect(page.getByRole("heading", { name: second.name, exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole("heading", { name: first.name, exact: true })).toHaveCount(0);
  await expect(page.getByTestId("task-workspace-loading-bar")).toHaveCount(0);
  await expect(explorer).toHaveAttribute("data-e2e-explorer", "persistent");
  await expect(explorer.getByRole("button", { name: `Expand ${folderName}` })).toHaveAttribute(
    "aria-expanded",
    "false",
  );

  // Hidden History from the previous task is dropped when the active task changes.
  await expect(page.locator('[data-workspace-tab="history"]')).toHaveCount(0);
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${second.id}\\?tab=history$`));
  const secondHistory = page.locator('[data-workspace-tab="history"]');
  await expect(secondHistory).toBeVisible();
  await expect(secondHistory).not.toHaveAttribute("data-e2e-history", "first");
  await expect(secondHistory.getByText("No runs yet")).toBeVisible({ timeout: 15_000 });

  // Standalone Design is rendered straight from the layout gate, without explorer.
  await page.goto(`/tasks/${first.id}/design`);
  await expect(page.getByTestId("operator-palette")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('aside[aria-label="Task explorer"]')).toHaveCount(0);
  await page.goto("/tasks");
  await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();
  expect(folder.id).toBeGreaterThan(0);
});

test("leaving embedded Design for another task or a folder immediately releases the lease", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const first = await createTask(page, `E2E lease switch a ${stamp}`);
  const second = await createTask(page, `E2E lease switch b ${stamp}`);
  const folder = await createFolder(page, `E2E lease folder ${stamp}`);
  const keyA = `e2e-lease-a-${stamp.replace(/[^a-zA-Z0-9]/g, "")}`;
  const keyB = `e2e-lease-b-${stamp.replace(/[^a-zA-Z0-9]/g, "")}`;

  const claimState = async (dagId: number, key: string) => {
    const response = await page.request.post(`/api/dags/${dagId}/design-lock`, {
      headers: { "X-Design-Lease": key },
    });
    return response.ok() ? ((await response.json()) as { state: string }).state : "error";
  };

  await page.goto(`/tasks/${first.id}?tab=design`);
  await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText("You are editing")).toHaveCount(0);
  const watchingA = await page.request.post(`/api/dags/${first.id}/design-lock`, {
    headers: { "X-Design-Lease": keyA },
  });
  expect(watchingA.ok(), await watchingA.text()).toBeTruthy();
  expect((await watchingA.json()).state).toBe("watching");

  await page.getByRole("link", { name: second.name, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${second.id}\\?tab=design$`));
  // Embedded Design keeps an sr-only copy of the title (accessible page
  // heading), so both headers carry the task name once the canvas loads.
  await expect(page.getByRole("heading", { name: second.name, exact: true }).first()).toBeVisible({
    timeout: 25_000,
  });
  await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText("You are editing")).toHaveCount(0);
  await expect
    .poll(() => claimState(first.id, keyA), { timeout: 10_000 })
    .toBe("holding");
  await page.request.delete(`/api/dags/${first.id}/design-lock`, {
    headers: { "X-Design-Lease": keyA },
  });

  const watchingB = await page.request.post(`/api/dags/${second.id}/design-lock`, {
    headers: { "X-Design-Lease": keyB },
  });
  expect(watchingB.ok(), await watchingB.text()).toBeTruthy();
  expect((await watchingB.json()).state).toBe("watching");

  // Returning to the folder overview (still in the shared explorer layout)
  // releases the second task's lease.
  await page.getByRole("button", { name: `Open folder ${folder.name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks\\?folder=${folder.id}$`));
  await expect(page.getByRole("heading", { name: folder.name, exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('aside[aria-label="Task explorer"]')).toBeVisible();
  await expect
    .poll(() => claimState(second.id, keyB), { timeout: 10_000 })
    .toBe("holding");
  await page.request.delete(`/api/dags/${second.id}/design-lock`, {
    headers: { "X-Design-Lease": keyB },
  });
});

test("connections deep links map legacy tabs to type filter pills and repeat clicks keep history clean", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(page);

  const expectType = async (label: string) => {
    await expect(page.getByTestId("connections-filter-bar").getByLabel("Type filter")).toContainText(label);
    await expect(page.getByTestId("active-filter-chips")).toContainText(`Type: ${label}`);
  };

  await page.goto("/connections?tab=smtp");
  await expect(page.getByRole("heading", { name: "Connections" })).toBeVisible({ timeout: 20_000 });
  await expectType("SMTP");
  await expect(page).toHaveURL(/\/connections\?tab=smtp$/);
  await expect(page.locator('[data-loading="true"]')).toHaveCount(0, { timeout: 15_000 });

  // Legacy ?tab=data-sources alias normalizes to ?tab=sources, and browser
  // history between full navigations restores the legacy SMTP deep link.
  await page.goto("/connections?tab=data-sources");
  await expect(page).toHaveURL(/\/connections\?tab=sources$/);
  await expectType("Data sources");
  await page.goBack();
  await expect(page).toHaveURL(/\/connections\?tab=smtp$/);
  await expectType("SMTP");
  await page.goForward();
  await expect(page).toHaveURL(/\/connections\?tab=sources$/);
  await expectType("Data sources");

  // In-place type filter changes use history.replaceState: the SMTP entry is
  // replaced by ?type=hosts, history length stays the same, and opening and
  // closing the popover without changing values adds no entry.
  await page.goto("/connections?tab=smtp");
  await expectType("SMTP");
  const connectionsHistoryBefore = await page.evaluate(() => window.history.length);
  await setConnectionTypes(page, ["hosts"]);
  await expect(page).toHaveURL(/\/connections\?type=hosts$/);
  await expectType("Hosts");
  expect(await page.evaluate(() => window.history.length)).toBe(connectionsHistoryBefore);
  await page.getByTestId("connections-filter-bar").getByLabel("Type filter").click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.getByTestId("facet-popover").getByRole("button", { name: "Done", exact: true }).click();
  expect(await page.evaluate(() => window.history.length)).toBe(connectionsHistoryBefore);
  await expect(page).toHaveURL(/\/connections\?type=hosts$/);
  // Back returns to the previous full-navigation entry (data-sources), not a
  // stacked SMTP entry; forward restores the replaced ?type=hosts URL + pill.
  await page.goBack();
  await expect(page).toHaveURL(/\/connections\?tab=sources$/);
  await expectType("Data sources");
  await page.goForward();
  await expect(page).toHaveURL(/\/connections\?type=hosts$/);
  await expectType("Hosts");

  // AC-3 (Admin): the same guard applies to Admin tabs.
  await page.goto("/admin?tab=users");
  await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible({ timeout: 20_000 });
  const usersPanel = page.locator('[data-tab-key="users"]');
  await expect(usersPanel).toBeVisible();
  await expect(usersPanel.locator('[data-loading="true"]')).toHaveCount(0, { timeout: 15_000 });
  await page.getByRole("tab", { name: "Teams" }).click();
  await expect(page).toHaveURL(/\/admin\?tab=teams$/);
  const teamsPanel = page.locator('[data-tab-key="teams"]');
  await expect(teamsPanel).toBeVisible();
  const adminHistoryBefore = await page.evaluate(() => window.history.length);
  await page.getByRole("tab", { name: "Teams" }).click();
  await page.getByRole("tab", { name: "Teams" }).click();
  expect(await page.evaluate(() => window.history.length)).toBe(adminHistoryBefore);
  await expect(page).toHaveURL(/\/admin\?tab=teams$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\?tab=users$/);
  await expect(page.getByRole("tab", { name: "Users" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(usersPanel).toBeVisible();
});
