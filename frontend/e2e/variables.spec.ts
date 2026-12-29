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
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

async function deleteVariableByKey(page: Page, key: string) {
  const listed = await page.request.get("/api/variables");
  if (!listed.ok()) return;
  const rows = (await listed.json()) as Array<{ id: number; key: string }>;
  for (const row of rows) {
    if (row.key === key) {
      await page.request.delete(`/api/variables/${row.id}`);
    }
  }
}

test("centralized variables create, execute, mask secrets, and delete", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = `${Date.now()}`;
  const plainKey = `E2E_PLAIN_${suffix}`;
  const secretKey = `E2E_SECRET_${suffix}`;
  const localKey = `E2E_LOCAL_${suffix}`;
  const plainValue = `plain-value-${suffix}`;
  const secretValue = `s3cr3t-${suffix}-value`;
  const localValue = `local-value-${suffix}`;
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  await signIn(page);
  try {
    await page.goto("/variables");
    await expect(page.getByRole("heading", { name: "Variables", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Variables" }).first()).toBeVisible();

    // Create a plain Global variable through the dialog.
    await page.getByRole("button", { name: "New variable" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "New variable" })).toBeVisible();
    await dialog.getByLabel("Key").fill(plainKey);
    await dialog.getByLabel("Value", { exact: true }).fill(plainValue);
    await dialog.getByLabel("Description").fill("E2E plain value");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toBeHidden();

    const search = page.getByLabel("Search variables");
    await search.fill(plainKey);
    const plainRow = page.getByRole("row").filter({ hasText: plainKey });
    await expect(plainRow).toContainText(plainValue);
    await expect(plainRow).toContainText("Global");
    await expect(plainRow).toContainText("Plain");

    // Create a Secret Global variable through the same dialog.
    await page.getByRole("button", { name: "New variable" }).click();
    const secretDialog = page.getByRole("dialog");
    await expect(secretDialog.getByRole("heading", { name: "New variable" })).toBeVisible();
    await secretDialog.getByLabel("Key").fill(secretKey);
    const secretSwitch = secretDialog.getByRole("switch", { name: "Secret value" });
    await expect(secretSwitch).toHaveAttribute("aria-checked", "false");
    await secretSwitch.click();
    await expect(secretSwitch).toHaveAttribute("aria-checked", "true");
    await secretDialog.getByLabel("Value (secret)").fill(secretValue);
    await secretDialog.getByLabel("Description").fill("E2E secret value");
    await secretDialog.getByRole("button", { name: "Create" }).click();
    await expect(secretDialog).toBeHidden();

    await search.fill(secretKey);
    const secretRow = page.getByRole("row").filter({ hasText: secretKey });
    await expect(secretRow).toContainText("••••••••");
    await expect(secretRow).toContainText("Secret");
    await expect(secretRow).not.toContainText(secretValue);
    await expect(page.locator("body")).not.toContainText(secretValue);

    // The API never returns the secret plaintext either.
    const listed = await page.request.get("/api/variables");
    expect(listed.ok()).toBeTruthy();
    const listedText = await listed.text();
    expect(listedText).not.toContain(secretValue);
    const secretApiRow = (
      JSON.parse(listedText) as Array<Record<string, unknown>>
    ).find((row) => row.key === secretKey);
    expect(secretApiRow).toMatchObject({
      value: null,
      is_secret: true,
      has_value: true,
      value_masked: "••••••••",
    });

    // Execute a Bash task that uses both variables via {{ var.<key> }}.
    const created = await json(
      await page.request.post("/api/dags", {
        data: { name: `E2E Variables ${suffix}`, concurrency: 2 },
      }),
    );
    const dagId = created.id as number;
    const pythonCode = [
      "import taskops",
      `print("sdk_plain=" + taskops.variable("${plainKey}"))`,
      `print("sdk_default=" + str(taskops.variable("E2E_MISSING_${suffix}", default="/tmp")))`,
      `print("sdk_secret=" + taskops.variable("${secretKey}"))`,
    ].join("\n");
    const localCode = [
      "import taskops",
      `print("sdk_local=" + taskops.variable("${localKey}"))`,
    ].join("\n");
    const definition = {
      nodes: [
        {
          id: "echo_vars",
          display_name: "echo_vars",
          operator: "bash",
          config: {
            command: `echo "plain={{ var.${plainKey} }} secret={{ var.${secretKey} }}"`,
          },
        },
        {
          id: "sdk_vars",
          display_name: "sdk_vars",
          operator: "python",
          config: { code: pythonCode },
        },
        {
          id: "sdk_local",
          display_name: "sdk_local",
          operator: "python",
          config: { code: localCode },
        },
      ],
      edges: [],
      variables: [{ name: localKey, value: localValue }],
    };
    await json(
      await page.request.post(`/api/dags/${dagId}/versions`, {
        data: { definition },
      }),
    );
    const triggered = await json(
      await page.request.post(`/api/dags/${dagId}/trigger`, { data: { inputs: {} } }),
    );
    const runId = triggered.id as number;
    await expect
      .poll(
        async () =>
          (await (await page.request.get(`/api/runs/${runId}`)).json()).status as string,
        { timeout: 45_000 },
      )
      .toBe("success");
    const run = await (await page.request.get(`/api/runs/${runId}`)).json();
    const attempts = run.attempts as Array<Record<string, unknown>>;
    const bashAttempt = attempts.find((row) => row.node_id === "echo_vars");
    expect(bashAttempt).toBeTruthy();
    const logResponse = await page.request.get(
      `/api/runs/${runId}/attempts/${bashAttempt!.id as number}/log`,
    );
    expect(logResponse.ok()).toBeTruthy();
    const log = (await logResponse.json()).content as string;
    expect(log).toContain(`plain=${plainValue}`);
    expect(log).toContain("secret=***");
    expect(log).not.toContain(secretValue);

    const pythonAttempt = attempts.find((row) => row.node_id === "sdk_vars");
    expect(pythonAttempt).toMatchObject({ status: "success" });
    const pythonLogResponse = await page.request.get(
      `/api/runs/${runId}/attempts/${pythonAttempt!.id as number}/log`,
    );
    expect(pythonLogResponse.ok()).toBeTruthy();
    const pythonLog = (await pythonLogResponse.json()).content as string;
    expect(pythonLog).toContain(`sdk_plain=${plainValue}`);
    expect(pythonLog).toContain("sdk_default=/tmp");
    expect(pythonLog).toContain("sdk_secret=***");
    expect(pythonLog).not.toContain(secretValue);

    const localAttempt = attempts.find((row) => row.node_id === "sdk_local");
    expect(localAttempt).toMatchObject({ status: "success" });
    const localLogResponse = await page.request.get(
      `/api/runs/${runId}/attempts/${localAttempt!.id as number}/log`,
    );
    expect(localLogResponse.ok()).toBeTruthy();
    const localLog = (await localLogResponse.json()).content as string;
    expect(localLog).toContain(`sdk_local=${localValue}`);

    // Edit the secret variable's description without replacing its value.
    await search.fill(secretKey);
    await secretRow.getByRole("button", { name: `Actions for ${secretKey}` }).click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    const editDialog = page.getByRole("dialog");
    await expect(editDialog.getByRole("heading", { name: "Edit variable" })).toBeVisible();
    await expect(editDialog.getByLabel("Key")).toBeDisabled();
    await expect(editDialog.getByLabel("Value (secret)")).toHaveValue("");
    await editDialog.getByLabel("Description").fill("E2E secret edited");
    await editDialog.getByRole("button", { name: "Save" }).click();
    await expect(editDialog).toBeHidden();
    await expect(secretRow).toContainText("E2E secret edited");

    // Delete both variables through the Delete dialog.
    for (const key of [secretKey, plainKey]) {
      await search.fill(key);
      const row = page.getByRole("row").filter({ hasText: key });
      await row.getByRole("button", { name: `Actions for ${key}` }).click();
      await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
      const deleteDialog = page.getByRole("dialog");
      await expect(deleteDialog).toContainText(`Delete variable “${key}”?`);
      await deleteDialog.getByRole("button", { name: "Delete" }).click();
      await expect(deleteDialog).toBeHidden();
      await expect(page.getByRole("row").filter({ hasText: key })).toHaveCount(0);
    }
    expect(consoleErrors).toEqual([]);
  } finally {
    await deleteVariableByKey(page, plainKey);
    await deleteVariableByKey(page, secretKey);
  }
});

test("wait node with a secret target masks logs and reschedule summaries", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const suffix = `${Date.now()}`;
  const key = `E2E_WAIT_${suffix}`;
  const wakeAt = "2099-01-01T08:00:00+08:00";
  const wakeAtUtc = "2099-01-01T00:00:00+00:00";
  await signIn(page);
  try {
    await json(
      await page.request.post("/api/variables", {
        data: {
          key,
          value: wakeAt,
          is_secret: true,
          description: "E2E wait target",
        },
      }),
    );
    const created = await json(
      await page.request.post("/api/dags", {
        data: { name: `E2E Wait Secret ${suffix}`, concurrency: 2 },
      }),
    );
    const dagId = created.id as number;
    await json(
      await page.request.post(`/api/dags/${dagId}/versions`, {
        data: {
          definition: {
            nodes: [
              {
                id: "wait",
                display_name: "wait",
                operator: "timedelta",
                config: {
                  mode: "target_time",
                  target_time: `{{ var.${key} }}`,
                },
              },
            ],
            edges: [],
            variables: [],
          },
        },
      }),
    );
    const triggered = await json(
      await page.request.post(`/api/dags/${dagId}/trigger`, { data: { inputs: {} } }),
    );
    const runId = triggered.id as number;
    await expect
      .poll(
        async () => {
          const body = await (await page.request.get(`/api/runs/${runId}`)).json();
          const wait = (body.attempts as Array<Record<string, unknown>>).find(
            (row) => row.node_id === "wait",
          );
          return typeof wait?.status === "string" ? wait.status : "";
        },
        { timeout: 45_000 },
      )
      .toBe("rescheduled");
    const body = await (await page.request.get(`/api/runs/${runId}`)).json();
    const wait = (body.attempts as Array<Record<string, unknown>>).find(
      (row) => row.node_id === "wait",
    )!;
    expect(wait.reschedule_at).toBeNull();
    expect(wait.reschedule_summary).toBe("wait until ***");
    expect((wait.sensor_state as Record<string, unknown>).summary).toBe("wait until ***");
    expect((wait.sensor_state as Record<string, unknown>).__wake_hidden__).toBe(true);
    expect(JSON.stringify(body)).not.toContain(wakeAt);
    expect(JSON.stringify(body)).not.toContain(wakeAtUtc);
    expect(String(wait.reschedule_summary)).not.toContain(wakeAt);
    expect(String(wait.reschedule_summary)).not.toContain(wakeAtUtc);

    const logResponse = await page.request.get(
      `/api/runs/${runId}/attempts/${wait.id as number}/log`,
    );
    expect(logResponse.ok()).toBeTruthy();
    const log = (await logResponse.json()).content as string;
    expect(log).toContain("running timedelta: wait until ***");
    expect(log).toContain("rescheduled (round 1): wait until ***; next check at ***");
    expect(log).not.toContain(wakeAt);
    expect(log).not.toContain(wakeAtUtc);

    const cancelled = await page.request.post(`/api/runs/${runId}/cancel`);
    expect(cancelled.ok()).toBeTruthy();
  } finally {
    await deleteVariableByKey(page, key);
  }
});

test("variables list uses usable mobile cards at 390px without horizontal scrolling", async ({
  page,
}) => {
  const suffix = `${Date.now()}`;
  const key = `E2E_MOBILE_${suffix}`;
  const value = `mobile-value-${suffix}`;
  await signIn(page);
  const created = await json(
    await page.request.post("/api/variables", {
      data: {
        key,
        value,
        is_secret: false,
        description: "Mobile card variable",
        team_id: null,
      },
    }),
  );
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/variables");
    await expect(page.getByRole("heading", { name: "Variables", level: 1 })).toBeVisible();

    const list = page.getByTestId("variables-mobile-list");
    await expect(list).toBeVisible();
    await page.getByLabel("Search variables").fill(key);
    const card = page.getByTestId(`variable-card-${key}`);
    await expect(card).toBeVisible();
    await expect(card).toContainText(key);
    await expect(card).toContainText(value);
    await expect(card).toContainText("Global");
    await expect(card).toContainText("Plain");
    await expect(card).toContainText("Mobile card variable");

    const edit = card.getByRole("button", { name: "Edit" });
    const remove = card.getByRole("button", { name: "Delete" });
    await expect(edit).toBeVisible();
    await expect(remove).toBeVisible();
    await expect(edit).toBeInViewport({ ratio: 1 });
    await expect(remove).toBeInViewport({ ratio: 1 });

    const sizes = await card.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(sizes.scrollWidth).toBeLessThanOrEqual(sizes.clientWidth + 1);
    const pageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(pageOverflow).toBeLessThanOrEqual(1);
    // The desktop table is hidden on the compact layout; no horizontal table scroll.
    await expect(page.getByRole("table")).toBeHidden();

    await edit.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Edit variable" })).toBeVisible();
    await expect(dialog.getByLabel("Description")).toHaveValue("Mobile card variable");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    await remove.click();
    const deleteDialog = page.getByRole("dialog");
    await expect(deleteDialog).toContainText(`Delete variable “${key}”?`);
    await deleteDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(deleteDialog).toBeHidden();
  } finally {
    await page.request.delete(`/api/variables/${created.id as number}`).catch(() => undefined);
  }
});
