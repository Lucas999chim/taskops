import { expect, test, type APIResponse, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username = ADMIN_USERNAME, password = ADMIN_PASSWORD) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
  return response.json();
}

async function createTask(page: Page, name: string): Promise<{ id: number; name: string }> {
  const created = await json(
    await page.request.post("/api/dags", { data: { name, concurrency: 1 } }),
  );
  return { id: created.id as number, name };
}

test("Dashboard, Tasks, Runs, and Task A <-> B switches render from cache without skeleton flash", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const taskA = await createTask(page, `E2E swr A ${stamp}`);
  const taskB = await createTask(page, `E2E swr B ${stamp}`);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(page.getByTestId("kpi-total-runs")).toBeVisible({ timeout: 15_000 });

  // Install a DOM observer that records any skeleton node ever inserted after warm-up.
  await page.evaluate(() => {
    const probe = { skeletons: [] as string[] };
    (window as unknown as { __swrProbe?: typeof probe }).__swrProbe = probe;
    const selector =
      '[data-slot="skeleton"], [aria-label="Loading dashboard"], [data-testid="table-skeleton-row"], [data-testid="task-history-skeleton"]';
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(selector) || node.querySelector(selector)) {
            probe.skeletons.push(`${window.location.pathname}: ${node.getAttribute("data-testid") ?? node.getAttribute("data-slot") ?? node.tagName}`);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });

  // Warm Tasks & Runs (wait for data fetches to settle).
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Tasks" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  const explorer = page.locator('aside[aria-label="Task explorer"]');
  await expect(explorer.getByRole("link", { name: taskA.name, exact: true })).toBeVisible({
    timeout: 15_000,
  });

  await explorer.getByRole("link", { name: taskA.name, exact: true }).click();
  await expect(page.getByRole("heading", { name: taskA.name, exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await explorer.getByRole("link", { name: taskB.name, exact: true }).click();
  await expect(page.getByRole("heading", { name: taskB.name, exact: true })).toBeVisible({
    timeout: 15_000,
  });

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Runs" }).click();
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-testid="task-runs-skeleton-row"]')).toHaveCount(0);
  await expect(page.getByRole("tabpanel", { name: "Task Runs" }).locator('[aria-busy="true"]')).toHaveCount(0);
  await expect(page.getByRole("tabpanel", { name: "Node Runs", includeHidden: true }).locator('[aria-busy="true"]')).toHaveCount(0);
  await page.waitForTimeout(300);

  // Reset probe now that Dashboard, Tasks, Task A, Task B, and Runs are warm in cache.
  await page.evaluate(() => {
    const probe = (window as unknown as { __swrProbe?: { skeletons: string[] } }).__swrProbe;
    if (probe) probe.skeletons = [];
  });

  // Delay Dashboard and Task A fetches to prove cached data renders instantaneously without skeletons.
  await page.route("**/api/dashboard/summary**", async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    try {
      await route.continue();
    } catch {
      // Aborted on navigation.
    }
  });
  await page.route(`**/api/dags/${taskA.id}`, async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    try {
      await route.continue();
    } catch {
      // Aborted on navigation.
    }
  });

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Dashboard" }).click();
  await expect(page.getByTestId("kpi-total-runs")).toBeVisible({ timeout: 500 });

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Tasks" }).click();
  await expect(explorer.getByRole("link", { name: taskA.name, exact: true })).toBeVisible({
    timeout: 500,
  });

  await explorer.getByRole("link", { name: taskA.name, exact: true }).click();
  await expect(page.getByRole("heading", { name: taskA.name, exact: true })).toBeVisible({
    timeout: 500,
  });

  await explorer.getByRole("link", { name: taskB.name, exact: true }).click();
  await expect(page.getByRole("heading", { name: taskB.name, exact: true })).toBeVisible({
    timeout: 500,
  });

  await explorer.getByRole("link", { name: taskA.name, exact: true }).click();
  await expect(page.getByRole("heading", { name: taskA.name, exact: true })).toBeVisible({
    timeout: 500,
  });

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Runs" }).click();
  await expect(page.getByRole("heading", { name: "Runs" })).toBeVisible({ timeout: 500 });

  const skeletons = await page.evaluate(
    () => (window as unknown as { __swrProbe?: { skeletons: string[] } }).__swrProbe?.skeletons ?? [],
  );
  expect(skeletons, "cached route and task switches must not flash skeletons").toEqual([]);
});

test("Dashboard cold-start cache survives delayed /api/auth/me without skeleton flash", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);

  let releaseAuthMe!: () => void;
  let authMeReleased = false;
  let summaryResolvedBeforeAuthMe = false;
  const authMeGate = new Promise<void>((resolve) => {
    releaseAuthMe = () => {
      if (!authMeReleased) {
        authMeReleased = true;
        resolve();
      }
    };
  });
  const safetyTimer = setTimeout(releaseAuthMe, 10_000);

  const authMeHandler = async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    if (route.request().method() === "GET") {
      await authMeGate;
    }
    try {
      await route.continue();
    } catch {
      // Aborted on navigation.
    }
  };
  const coldSummaryHandler = async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    if (route.request().method() === "GET") {
      const response = await route.fetch();
      if (!authMeReleased) {
        summaryResolvedBeforeAuthMe = true;
      }
      await route.fulfill({ response });
      setTimeout(releaseAuthMe, 400);
      return;
    }
    try {
      await route.continue();
    } catch {
      // Aborted on navigation.
    }
  };

  await page.route("**/api/auth/me", authMeHandler);
  await page.route("**/api/dashboard/summary**", coldSummaryHandler);

  try {
    const authMeDone = page.waitForResponse(
      (res) => res.url().includes("/api/auth/me") && res.request().method() === "GET" && res.status() === 200,
      { timeout: 15_000 },
    );
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByTestId("kpi-total-runs")).toBeVisible({ timeout: 15_000 });
    expect(summaryResolvedBeforeAuthMe, "/api/dashboard/summary must resolve before /api/auth/me").toBe(true);
    await authMeDone;
    // Let SessionGate's .then handler run setQueryCacheOwner() before switching routes.
    await page.waitForTimeout(100);
  } finally {
    clearTimeout(safetyTimer);
    releaseAuthMe();
    await page.unroute("**/api/auth/me", authMeHandler);
    await page.unroute("**/api/dashboard/summary**", coldSummaryHandler);
  }

  await page.evaluate(() => {
    const probe = { skeletons: [] as string[] };
    (window as unknown as { __swrProbe?: typeof probe }).__swrProbe = probe;
    const selector =
      '[data-slot="skeleton"], [aria-label="Loading dashboard"], [data-testid="table-skeleton-row"], [data-testid="task-history-skeleton"]';
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(selector) || node.querySelector(selector)) {
            probe.skeletons.push(
              `${window.location.pathname}: ${node.getAttribute("data-testid") ?? node.getAttribute("data-slot") ?? node.tagName}`,
            );
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });

  const tasksLoaded = page
    .waitForResponse(
      (res) => res.url().includes("/api/dags") && res.request().method() === "GET" && res.status() === 200,
      { timeout: 15_000 },
    )
    .catch(() => undefined);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Tasks" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible({ timeout: 15_000 });
  // Let the initial cold load of /tasks finish so its skeleton isn't mistaken for a Dashboard switch flash.
  await tasksLoaded;
  await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(300);

  await page.evaluate(() => {
    const probe = (window as unknown as { __swrProbe?: { skeletons: string[] } }).__swrProbe;
    if (probe) probe.skeletons = [];
  });

  await page.route("**/api/dashboard/summary**", async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    try {
      await route.continue();
    } catch {
      // Aborted on navigation.
    }
  });

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Dashboard" }).click();
  await expect(page.getByTestId("kpi-total-runs")).toBeVisible({ timeout: 500 });
  await page.waitForTimeout(350);

  const skeletons = await page.evaluate(
    () => (window as unknown as { __swrProbe?: { skeletons: string[] } }).__swrProbe?.skeletons ?? [],
  );
  expect(skeletons, "cold-start Dashboard cache must survive delayed /api/auth/me").toEqual([]);
});

test("logging out and signing in as a restricted user clears all cached admin data", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const secretTask = await createTask(page, `E2E admin only ${stamp}`);
  const restrictedUser = `swr-user-${stamp}`;
  const password = "password-123";
  const created = await page.request.post("/api/local-users", {
    data: { username: restrictedUser, password, is_global_admin: false, team_ids: [] },
  });
  expect(created.status()).toBe(201);
  const user = (await created.json()) as { id: number };

  try {
    await page.goto("/tasks");
    await expect(page.getByRole("link", { name: secretTask.name, exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page).toHaveURL(/\/login$/);

    await page.getByPlaceholder("Username").fill(restrictedUser);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText("No tasks are shared with you")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(secretTask.name)).toHaveCount(0);

    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Tasks" }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByText(secretTask.name)).toHaveCount(0);
  } finally {
    await page.request.post("/api/auth/logout").catch(() => undefined);
    await signIn(page).catch(() => undefined);
    await page.request.delete(`/api/local-users/${user.id}`).catch(() => undefined);
  }
});
