import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function createDag(page: Page, name: string, folderId?: number): Promise<number> {
  const created = await page.request.post("/api/dags", {
    data: { name, concurrency: 1, ...(folderId === undefined ? {} : { folder_id: folderId }) },
  });
  expect(created.status(), await created.text()).toBe(201);
  return (await created.json()).id as number;
}

async function expectEditing(page: Page, timeout = 20_000) {
  await expect(page.locator('[data-lease-phase="editing"]:visible')).toBeVisible({ timeout });
  await expect(page.getByText("You are editing")).toHaveCount(0);
  await expect(
    page.getByText(/is editing — canvas is read-only until they leave\./),
  ).toHaveCount(0);
}

function simpleDefinition(command: string, displayName = "Bash") {
  return {
    nodes: [
      {
        id: "start",
        display_name: "Start",
        operator: "start",
        config: {},
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 120 },
      },
      {
        id: "n2",
        display_name: displayName,
        operator: "bash",
        config: { command },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 120 },
      },
    ],
    edges: [{ source: "start", target: "n2" }],
    variables: [],
  };
}

test("design editing claims the BFF lease and guards unsaved changes", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/dags", {
    data: { name: `E2E design lease ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const dagId = (await created.json()).id as number;

  await page.goto(`/tasks/${dagId}/design`);
  await expectEditing(page);
  await expect(page.getByRole("button", { name: "Exit editing" })).toHaveCount(0);
  const addBash = page.getByRole("button", { name: "Bash", exact: true });
  await expect(addBash).toBeEnabled();
  await addBash.click();

  await expect(page.getByText("Unsaved").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Exit editing" })).toHaveCount(0);

  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}/design$`));
});

test("leaving standalone Design releases the lock for the next editor", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const dagId = await createDag(page, `E2E lease release ${Date.now()}`);
  await page.goto(`/tasks/${dagId}/design`);
  await expectEditing(page);
  await expect(page.getByRole("button", { name: "Exit editing" })).toHaveCount(0);

  const nextKey = "e2e-next-editor-0123456789abcdef";
  const watching = await page.request.post(`/api/dags/${dagId}/design-lock`, {
    headers: { "X-Design-Lease": nextKey },
  });
  expect(watching.status(), await watching.text()).toBe(200);
  expect((await watching.json()).state).toBe("watching");

  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect
    .poll(
      async () => {
        const claimed = await page.request.post(`/api/dags/${dagId}/design-lock`, {
          headers: { "X-Design-Lease": nextKey },
        });
        return claimed.ok() ? (await claimed.json()).state : "error";
      },
      { timeout: 10_000 },
    )
    .toBe("holding");
  await page.request.delete(`/api/dags/${dagId}/design-lock`, {
    headers: { "X-Design-Lease": nextKey },
  });
});

test("embedded design guards folder, task and tab navigation and saves the draft before leaving", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-leave`;
  const folderResponse = await page.request.post("/api/folders", {
    data: { name: `E2E leave folder ${suffix}` },
  });
  expect(folderResponse.status(), await folderResponse.text()).toBe(201);
  const folder = (await folderResponse.json()) as { id: number; name: string };
  const firstId = await createDag(page, `E2E leave first ${suffix}`, folder.id);
  const secondName = `E2E leave second ${suffix}`;
  const secondId = await createDag(page, secondName, folder.id);

  await page.goto(`/tasks/${firstId}?tab=design`);
  const palette = page.getByTestId("operator-palette");
  await expect(palette.getByRole("button", { name: "Bash", exact: true })).toBeEnabled();
  await palette.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  // Explorer folder, task link, and tab switch all go through DesignLeaveGuard.
  await page.getByRole("button", { name: `Open folder ${folder.name}` }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save draft & leave" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish & leave" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Discard & leave" })).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(page.getByText("Leave this page?")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/tasks/${firstId}\\?tab=design$`));

  await page.getByRole("link", { name: secondName }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${firstId}\\?tab=design$`));

  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page).toHaveURL(new RegExp(`/tasks/${firstId}\\?tab=design$`));

  // Saving from the guard persists the draft and only then leaves the tab.
  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Save draft & leave" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${firstId}\\?tab=run$`));
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/dags/${firstId}/draft`);
      if (!response.ok()) return false;
      const body = (await response.json()) as {
        definition: { nodes?: Array<{ operator?: string }> } | null;
      };
      return body.definition?.nodes?.some((node) => node.operator === "bash") === true;
    })
    .toBe(true);

  // Returning to Design reloads the saved draft.
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${firstId}\\?tab=design$`));
  await expect(page.locator(".react-flow__node")).toHaveCount(2, { timeout: 20_000 });
  await expectEditing(page);
  await expect(secondId).toBeGreaterThan(0);
});

test("discarding an embedded design draft clears the dirty marker and reloads the server draft", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const dagId = await createDag(page, `E2E discard dirty ${Date.now()}`);
  await page.goto(`/tasks/${dagId}?tab=design`);
  await expectEditing(page);
  const palette = page.getByTestId("operator-palette");
  await expect(palette.getByRole("button", { name: "Bash", exact: true })).toBeEnabled();
  await palette.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.getByText("Unsaved").first()).toBeVisible();
  await expect(page.getByTestId("design-tab-dirty")).toBeVisible();

  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Discard & leave", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=run$`));
  await expect(page.getByRole("tab", { name: "Run" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("design-tab-dirty")).toHaveCount(0);

  // The discarded edits never reached the server draft.
  const draftResponse = await page.request.get(`/api/dags/${dagId}/draft`);
  expect(draftResponse.ok(), await draftResponse.text()).toBeTruthy();
  const draftBody = (await draftResponse.json()) as { definition: unknown };
  expect(draftBody.definition).toBeNull();

  // Returning to Design reloads the empty server draft, not the discarded node.
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=design$`));
  await expect(page.getByText("Start here")).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".react-flow__node")).toHaveCount(1);
  await expect(page.locator(".react-flow__node").filter({ hasText: "Bash" })).toHaveCount(0);
  await expect(page.getByTestId("design-tab-dirty")).toHaveCount(0);
});

test("failed Save draft & leave stays on the canvas with a validation toast", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const dagId = await createDag(page, `E2E failed save leave ${Date.now()}`);
  const legacyDefinition = simpleDefinition("echo hello");
  legacyDefinition.nodes[1].config = {
    command: "echo hello",
    timeout_seconds: { reason: "legacy" },
  } as never;
  const expected = "n2: timeout_seconds must be a finite number between 0 and 86400";
  await page.route(new RegExp(`/api/dags/${dagId}/draft$`), async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ definition: legacyDefinition, workdir_root: "/tmp" }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto(`/tasks/${dagId}?tab=design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(2);
  await expectEditing(page);
  await page.locator(".react-flow__node").filter({ hasText: "Bash" }).click();
  const inspector = page.locator("#design-inspector");
  const label = inspector
    .locator(".inspector-field")
    .filter({ hasText: "Node label" })
    .locator("input");
  await expect(inspector).toBeVisible();
  await expect(label).toBeVisible({ timeout: 20_000 });
  await expect(label).toBeEditable();
  await label.fill("Dirty label");
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Save draft & leave" }).click();
  await expect(page.getByRole("status").filter({ hasText: expected })).toBeVisible();
  await expect(page.getByText("Leave this page?")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=design$`));
  await expect(page.getByRole("tab", { name: "Design" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(label).toHaveValue("Dirty label");
});

test("leaving Design releases the lease and returning re-claims and reloads the latest draft", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const dagId = await createDag(page, `E2E lease lifecycle ${Date.now()}`);
  const saved = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: simpleDefinition("echo v1") },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`/tasks/${dagId}?tab=design`);
  await expectEditing(page);
  const secondKey = "e2e-second-tab-0123456789abcdef";
  const viewing = await page.request.post(`/api/dags/${dagId}/design-lock`, {
    headers: { "X-Design-Lease": secondKey },
  });
  expect(viewing.status(), await viewing.text()).toBe(200);
  expect((await viewing.json()).state).toBe("watching");

  await page.getByRole("tab", { name: "Run" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=run$`));
  await expect
    .poll(
      async () => {
        const claimed = await page.request.post(`/api/dags/${dagId}/design-lock`, {
          headers: { "X-Design-Lease": secondKey },
        });
        return claimed.ok() ? (await claimed.json()).state : "error";
      },
      { timeout: 10_000 },
    )
    .toBe("holding");

  const updated = await page.request.put(`/api/dags/${dagId}/draft`, {
    headers: { "X-Design-Lease": secondKey },
    data: { definition: simpleDefinition("echo v2", "Synced later") },
  });
  expect(updated.status(), await updated.text()).toBe(200);
  const released = await page.request.delete(`/api/dags/${dagId}/design-lock`, {
    headers: { "X-Design-Lease": secondKey },
  });
  expect(released.status()).toBe(204);

  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=design$`));
  await expectEditing(page);
  await expect(
    page.locator(".react-flow__node").filter({ hasText: "Synced later" }),
  ).toHaveCount(1, { timeout: 20_000 });
});

test("watch mode shows a read-only warning, blocks edits and claims once the holder leaves", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const holderName = `e2e-holder-${suffix}`;
  const holderPassword = "secret123";
  const createdUser = await page.request.post("/api/local-users", {
    data: { username: holderName, password: holderPassword, is_global_admin: false },
  });
  expect(createdUser.status(), await createdUser.text()).toBe(201);
  const rolesResponse = await page.request.get("/api/roles");
  expect(rolesResponse.ok(), await rolesResponse.text()).toBeTruthy();
  const roles = (await rolesResponse.json()) as Array<{ id: number; name: string }>;
  const editorRole = roles.find((role) => role.name === "Editor");
  expect(editorRole).toBeTruthy();

  const dagId = await createDag(page, `E2E lease watch ${suffix}`);
  const saved = await page.request.put(`/api/dags/${dagId}/draft`, {
    data: { definition: simpleDefinition("echo watched") },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  const acl = await page.request.put(`/api/dags/${dagId}/acls`, {
    data: {
      entries: [
        {
          subject_type: "user",
          subject_id: holderName,
          role_id: editorRole!.id,
          effect: "allow",
        },
      ],
    },
  });
  expect(acl.status(), await acl.text()).toBe(200);

  const holderKey = "e2e-other-holder-0123456789abcdef";
  const holder = await playwrightRequest.newContext({
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:43123",
  });
  try {
    const login = await holder.post("/api/auth/login", {
      data: { username: holderName, password: holderPassword },
    });
    expect(login.status(), await login.text()).toBe(200);
    const held = await holder.post(`/api/dags/${dagId}/design-lock`, {
      headers: { "X-Design-Lease": holderKey },
    });
    expect(held.status(), await held.text()).toBe(200);
    expect((await held.json()).state).toBe("holding");

    await page.goto(`/tasks/${dagId}?tab=design`);
    const readOnlyWarning = `${holderName} is editing — canvas is read-only until they leave.`;
    await expect(page.getByText(readOnlyWarning)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-lease-phase="watching"]:visible')).toBeVisible();
    await expect(page.getByText("You are editing")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Exit editing" })).toHaveCount(0);
    await expect(page.getByTestId("operator-palette-item-bash")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(0);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);

    // Clean navigation away from a watched canvas stays unguarded.
    await page.getByRole("tab", { name: "Run" }).click();
    await expect(page.getByText("Leave this page?")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=run$`));

    // Returning still watches while the holder is active, then claims after release.
    await page.getByRole("tab", { name: "Design" }).click();
    await expect(page.getByText(readOnlyWarning)).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-lease-phase="watching"]:visible')).toBeVisible();
    const released = await holder.delete(`/api/dags/${dagId}/design-lock`, {
      headers: { "X-Design-Lease": holderKey },
    });
    expect(released.status()).toBe(204);
    await expectEditing(page);
    await expect(page.getByTestId("operator-palette-item-bash")).toBeEnabled();
    await expect(page.getByRole("button", { name: "Save draft" })).toBeVisible();
  } finally {
    await holder.dispose();
    await page.request.delete(`/api/dags/${dagId}/design-lock`, {
      headers: { "X-Design-Lease": holderKey },
    });
  }
});

test("browser back from a dirty embedded Design canvas is guarded", async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const name = `E2E back guard ${Date.now()}`;
  const dagId = await createDag(page, name);
  await page.goto("/tasks");
  await page.getByRole("link", { name }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}$`));
  await page.getByRole("tab", { name: "Design" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=design$`));
  const palette = page.getByTestId("operator-palette");
  await expect(palette.getByRole("button", { name: "Bash", exact: true })).toBeEnabled({
    timeout: 20_000,
  });
  await palette.getByRole("button", { name: "Bash", exact: true }).click();
  await expect(page.getByText("Unsaved").first()).toBeVisible();

  await page.evaluate(() => window.history.back());
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${dagId}\\?tab=design$`));

  await page.evaluate(() => window.history.back());
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await page.getByRole("button", { name: "Discard & leave", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks$/);
});
