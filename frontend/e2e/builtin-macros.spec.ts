import { expect, test, type APIResponse, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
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

function macauDate(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Macau",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

test("operator guide documents built-in macros and a run expands ds and run.id", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);

  await page.goto("/operator-guide#placeholders");
  const placeholders = page.getByTestId("guide-section-placeholders");
  await expect(placeholders).toBeVisible();
  for (const macro of [
    "{{ ds }}",
    "{{ ds_nodash }}",
    "{{ yesterday_ds }}",
    "{{ tomorrow_ds }}",
    "{{ ts }}",
    "{{ run.id }}",
    "{{ run.dag_id }}",
    "{{ run.dag_name }}",
    "{{ run.trigger_type }}",
    "{{ run.logical_date }}",
    "{{ run.timezone }}",
  ]) {
    await expect(placeholders).toContainText(macro);
  }
  await expect(placeholders).toContainText("Asia/Macau");
  await expect(placeholders).toContainText("run.scheduled_for");

  const suffix = `${Date.now()}`;
  const created = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E Builtin Macros ${suffix}`, concurrency: 1 },
    }),
  );
  const dagId = created.id as number;
  const definition = {
    nodes: [
      {
        id: "bash_macros",
        display_name: "bash_macros",
        operator: "bash",
        config: {
          command:
            'echo "E2E_MACRO ds={{ ds }} nodash={{ ds_nodash }} run={{ run.id }} type={{ run.trigger_type }} tz={{ run.timezone }}"',
        },
      },
      {
        id: "python_macros",
        display_name: "python_macros",
        operator: "python",
        config: {
          code: [
            "import taskops",
            "ctx = taskops.get_context()",
            'print("PYCTX", ctx["ds"], ctx["timezone"], ctx["trigger_type"], bool(ctx["logical_date"]))',
          ].join("\n"),
        },
      },
    ],
    edges: [],
  };
  await json(
    await page.request.post(`/api/dags/${dagId}/versions`, {
      data: { definition },
    }),
  );
  const before = macauDate(new Date());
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
  const after = macauDate(new Date());
  const run = await (await page.request.get(`/api/runs/${runId}`)).json();
  const attempts = run.attempts as Array<Record<string, unknown>>;
  const bashAttempt = attempts.find((row) => row.node_id === "bash_macros");
  expect(bashAttempt).toMatchObject({ status: "success" });
  const bashLogResponse = await page.request.get(
    `/api/runs/${runId}/attempts/${bashAttempt!.id as number}/log`,
  );
  expect(bashLogResponse.ok()).toBeTruthy();
  const bashLog = (await bashLogResponse.json()).content as string;
  const dates = before === after ? [before] : [before, after];
  expect(
    dates.some((date) =>
      bashLog.includes(
        `E2E_MACRO ds=${date} nodash=${date.replaceAll("-", "")} run=${runId} type=manual tz=Asia/Macau`,
      ),
    ),
    bashLog,
  ).toBe(true);

  const pythonAttempt = attempts.find((row) => row.node_id === "python_macros");
  expect(pythonAttempt).toMatchObject({ status: "success" });
  const pythonLogResponse = await page.request.get(
    `/api/runs/${runId}/attempts/${pythonAttempt!.id as number}/log`,
  );
  expect(pythonLogResponse.ok()).toBeTruthy();
  const pythonLog = (await pythonLogResponse.json()).content as string;
  expect(
    dates.some((date) => pythonLog.includes(`PYCTX ${date} Asia/Macau manual True`)),
    pythonLog,
  ).toBe(true);
  expect(errors).toEqual([]);
});
