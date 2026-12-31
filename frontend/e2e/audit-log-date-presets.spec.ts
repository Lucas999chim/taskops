import { expect, test, type APIResponse, type Page } from "@playwright/test";

const USERNAME = process.env.E2E_USERNAME ?? "admin";
const PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(USERNAME);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function ok(response: APIResponse) {
  expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
}

async function pickDateTime(
  page: Page,
  label: string,
  ymd: string,
  hour: string,
  minute: string,
) {
  const [year, month, day] = ymd.split("-").map(Number);
  await page.getByRole("button", { name: label }).click();
  const dialog = page.getByRole("dialog", { name: "Choose date and time" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Month", { exact: true }).selectOption(String(month));
  await dialog.getByLabel("Year", { exact: true }).selectOption(String(year));
  const dayLabel = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
  await dialog.getByRole("button", { name: dayLabel, exact: true }).click();
  await dialog.getByLabel("Hour", { exact: true }).selectOption(hour);
  await dialog.getByLabel("Minute", { exact: true }).selectOption(minute);
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog).toBeHidden();
}

function ymdOffset(days: number): string {
  const date = new Date(Date.now() + days * 86_400_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

test("Audit Log defaults to Last 7 days, persists bounded presets, and blocks custom ranges over 90 days", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signIn(page);
  const facetRequests: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/audits/facets") facetRequests.push(url);
  });
  const suffix = Date.now();
  const key = `E2E_AUDIT_DATE_${suffix}`;
  const created = await page.request.post("/api/variables", {
    data: { key, value: "value", is_secret: false, description: "audit date preset fixture" },
  });
  await ok(created);
  const variableId = ((await created.json()) as { id: number }).id;

  try {
    await page.goto("/admin?tab=audit");
    const bar = page.getByTestId("audit-filter-bar");
    const range = bar.getByRole("group", { name: "Time range" });
    await expect(range).toBeVisible();
    await expect(range.getByRole("button", { name: "Last 7 days", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    for (const label of ["Last 24 hours", "Last 30 days", "Custom"]) {
      await expect(range.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await expect(range.getByRole("button", { name: "All", exact: true })).toHaveCount(0);
    await expect(page.getByText(/default Last 7 days|max 90-day range/i)).toHaveCount(0);

    // Facet counts follow the default Last 7 days window instead of an unbounded request.
    await expect.poll(() => facetRequests.length).toBeGreaterThan(0);
    const initialFacets = facetRequests.at(-1)!;
    expect(initialFacets.searchParams.get("to")).toBeNull();
    expect(
      Math.abs(Date.parse(initialFacets.searchParams.get("from") ?? "") - (Date.now() - 7 * 86_400_000)),
    ).toBeLessThan(120_000);

    const search = bar.getByLabel("Search audit entries");
    await search.fill(key);
    const matchingRow = page.getByRole("row").filter({ hasText: key });
    await expect(matchingRow).toBeVisible();

    // A record written moments ago stays visible in the Last 24 hours preset.
    await range.getByRole("button", { name: "Last 24 hours", exact: true }).click();
    await expect(range.getByRole("button", { name: "Last 24 hours", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(matchingRow).toBeVisible();
    await expect(page).toHaveURL(/audit_range=24h/);
    await expect
      .poll(() => {
        const last = facetRequests.at(-1);
        return Math.abs(
          Date.parse(last?.searchParams.get("from") ?? "") - (Date.now() - 86_400_000),
        );
      })
      .toBeLessThan(120_000);

    // Switching another filter keeps the chosen time preset.
    await bar.getByLabel("Filter by action").click();
    await page.getByLabel("Search action options").fill("variable_created");
    await page.locator('[role="option"][data-value="variable_created"]').click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(range.getByRole("button", { name: "Last 24 hours", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(matchingRow).toBeVisible();
    await page.getByRole("button", { name: "Remove Action: Variable created chip" }).click();

    // Reloading keeps the preset from the URL instead of falling back to all data.
    await page.reload();
    await expect(range.getByRole("button", { name: "Last 24 hours", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page).toHaveURL(/audit_range=24h/);

    await range.getByRole("button", { name: "Last 30 days", exact: true }).click();
    await expect(range.getByRole("button", { name: "Last 30 days", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page).toHaveURL(/audit_range=30d/);
    await expect
      .poll(() => {
        const last = facetRequests.at(-1);
        return Math.abs(
          Date.parse(last?.searchParams.get("from") ?? "") - (Date.now() - 30 * 86_400_000),
        );
      })
      .toBeLessThan(120_000);
    await search.fill(key);
    await expect(matchingRow).toBeVisible();

    // Custom validates order and the 90-day cap inline without issuing a query
    // or an invalid facets request, and explains why the table is empty.
    const facetsBeforeInvalid = facetRequests.length;
    await range.getByRole("button", { name: "Custom", exact: true }).click();
    await pickDateTime(page, "Recorded from", "2020-01-01", "00", "00");
    await pickDateTime(page, "Recorded to", ymdOffset(0), "23", "59");
    await expect(
      bar.getByRole("alert").filter({ hasText: "Custom ranges are limited to 90 days" }),
    ).toBeVisible();
    await expect(page).toHaveURL(/audit_range=custom/);
    await expect(
      page.getByText("Adjust the date range above to load audit entries."),
    ).toBeVisible();
    await expect(page.getByText("No audit entries match these filters")).toHaveCount(0);
    expect(facetRequests).toHaveLength(facetsBeforeInvalid);
    expect(
      facetRequests.every((url) => !(url.searchParams.get("from") ?? "").startsWith("2020-01-01")),
    ).toBe(true);

    await pickDateTime(page, "Recorded from", ymdOffset(-1), "00", "00");
    await pickDateTime(page, "Recorded to", ymdOffset(1), "23", "59");
    await expect(bar.getByRole("alert")).toHaveCount(0);
    await expect(range.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect
      .poll(() => {
        const last = facetRequests.at(-1);
        return (
          facetRequests.length > facetsBeforeInvalid &&
          Boolean(last?.searchParams.get("from")) &&
          Boolean(last?.searchParams.get("to"))
        );
      })
      .toBe(true);
    await search.fill(key);
    await expect(matchingRow).toBeVisible();

    await page.reload();
    await expect(range.getByRole("button", { name: "Custom", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page).toHaveURL(/audit_range=custom/);
    await expect(page).toHaveURL(/audit_from=/);

    await bar.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(range.getByRole("button", { name: "Last 7 days", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page).not.toHaveURL(/audit_range=/);
    await expect(page).not.toHaveURL(/audit_from=/);
  } finally {
    await page.request.delete(`/api/variables/${variableId}`);
  }
});
