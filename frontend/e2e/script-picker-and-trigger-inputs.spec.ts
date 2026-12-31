import { expect, test, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("W5-PR3: script file picker & Example 12 trigger_task auto-discovery work in light and dark themes", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const consoleErrors: string[] = [];
  const httpErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("response", (response) => {
    const url = response.url();
    if (
      url.includes("/api/") &&
      response.status() >= 400 &&
      !url.includes("/api/operators/scripts")
    ) {
      httpErrors.push(`${response.status()} ${url}`);
    }
  });

  // Unauthenticated request to GET /operators/scripts must return 401.
  const unauthResp = await page.request.get("/api/operators/scripts");
  expect(unauthResp.status()).toBe(401);

  await signIn(page);

  // Authenticated GET /operators/scripts returns bounded, safe POSIX relative paths.
  const scriptsResp = await page.request.get("/api/operators/scripts");
  expect(scriptsResp.status()).toBe(200);
  const scriptsBody = (await scriptsResp.json()) as {
    root_configured: boolean;
    scripts: string[];
    truncated: boolean;
  };
  expect(typeof scriptsBody.root_configured).toBe("boolean");
  expect(Array.isArray(scriptsBody.scripts)).toBe(true);
  expect(typeof scriptsBody.truncated).toBe("boolean");
  for (const scriptPath of scriptsBody.scripts) {
    expect(scriptPath.endsWith(".py")).toBe(true);
    expect(scriptPath.startsWith("/")).toBe(false);
    expect(scriptPath.includes("..")).toBe(false);
  }

  // Open Example 12 (12 Cross-Task Orchestration) in Design view and inspect trigger-child.
  const dags = (await (await page.request.get("/api/dags")).json()) as Array<{
    id: number;
    name: string;
  }>;
  const example12 = dags.find((dag) => dag.name === "12 Cross-Task Orchestration");
  expect(example12, "Example 12 must be seeded").toBeTruthy();

  await page.goto(`/tasks/${example12!.id}/design`);
  await expect(page.locator(".react-flow__node")).toHaveCount(4);
  await page.locator(".react-flow__node").filter({ hasText: "Trigger child task" }).click();

  const inspector = page.locator("#design-inspector");
  await expect(inspector.getByTestId("trigger-structured-inputs")).toBeVisible();
  await expect(inspector.getByTestId("trigger-input-field-name")).toBeVisible();
  await expect(inspector.getByTestId("trigger-input-field-greeting")).toBeVisible();
  await expect(inspector.getByTestId("trigger-input-field-repeat")).toBeVisible();
  await expect(inspector.getByTestId("trigger-input-field-excited")).toBeVisible();

  await expect(inspector.locator('input[aria-label="name"]')).toHaveValue("{{ input.callee_name }}");
  await expect(inspector.getByTestId("trigger-input-field-greeting")).toContainText("Welcome");
  await expect(inspector.locator('input[aria-label="repeat"]')).toHaveValue("2");
  await expect(inspector.getByTestId("trigger-input-field-excited")).toContainText("true");

  // Verify Raw JSON toggle round-trips cleanly.
  await inspector.getByTestId("trigger-inputs-mode-toggle").click();
  await expect(inspector.locator('[data-field="inputs"] textarea')).toBeVisible();
  const rawJson = await inspector.locator('[data-field="inputs"] textarea').inputValue();
  expect(JSON.parse(rawJson)).toEqual({
    name: "{{ input.callee_name }}",
    greeting: "Welcome",
    repeat: 2,
    excited: true,
  });
  await inspector.getByTestId("trigger-inputs-mode-toggle").click();
  await expect(inspector.getByTestId("trigger-structured-inputs")).toBeVisible();

  // Check Dark and Light themes stay readable.
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(inspector.getByTestId("trigger-structured-inputs")).toBeVisible();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  // Create a temp task to verify script file picker + manual templated path without mutating Example 12.
  const created = await page.request.post("/api/dags", {
    data: { name: `W5-PR3 picker check ${Date.now()}`, concurrency: 1 },
  });
  expect(created.status()).toBe(201);
  const pickerDagId = (await created.json()).id as number;
  try {
    const version = await page.request.post(`/api/dags/${pickerDagId}/versions`, {
      data: {
        definition: {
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
              id: "py",
              display_name: "Script Runner",
              operator: "python",
              config: { mode: "file", script: scriptsBody.scripts[0] ?? "e2e/file_mode.py" },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 300, y: 120 },
            },
          ],
          edges: [{ source: "start", target: "py" }],
          variables: [],
        },
      },
    });
    expect(version.status()).toBe(201);

    await page.goto(`/tasks/${pickerDagId}/design`);
    await page.locator(".react-flow__node").filter({ hasText: "Script Runner" }).click();
    await expect(inspector.getByTestId("script-picker")).toBeVisible();
    await expect(inspector.getByTestId("script-picker-hint")).toBeVisible();
    const pathInput = inspector.locator('input[aria-label="Script file path"]');
    if (scriptsBody.scripts.length > 0) {
      await inspector.getByRole("combobox", { name: "Discovered script files" }).click();
      await page.getByRole("option", { name: scriptsBody.scripts[0], exact: true }).click();
      await expect(pathInput).toHaveValue(scriptsBody.scripts[0]);
    }
    await pathInput.fill("jobs/{{ input.script }}.py");
    await expect(pathInput).toHaveValue("jobs/{{ input.script }}.py");
  } finally {
    await page.request.delete(`/api/dags/${pickerDagId}`);
  }

  expect(httpErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
