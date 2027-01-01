import { expect, test, type Locator, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function json(response: import("@playwright/test").APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function chooseOption(page: Page, trigger: Locator, optionName: string) {
  await trigger.click();
  await page.getByRole("option", { name: optionName, exact: true }).click();
}

async function expectNoEffectControls(dialog: Locator) {
  await expect(dialog.getByLabel("ACL effect")).toHaveCount(0);
  await expect(dialog.getByLabel("New ACL effect")).toHaveCount(0);
  await expect(dialog.getByText("Allow", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("Deny", { exact: true })).toHaveCount(0);
}

async function expectScrollableList(dialog: Locator) {
  const list = dialog.getByTestId("access-entry-list");
  await expect(list).toBeVisible();
  const box = await list.boundingBox();
  expect(box?.height ?? 0).toBeLessThanOrEqual(296);
  const scroll = await list.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth + 1);
}

test("task and folder access dialogs share the single-role editor", async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const teamName = `E2E ACL Team ${suffix}`;
  const folderName = `E2E ACL Folder ${suffix}`;
  const userOne = `e2e-acl-one-${suffix}`;
  const userTwo = `e2e-acl-two-${suffix}`;

  const team = await json(await page.request.post("/api/teams", { data: { name: teamName } }));
  for (const username of [userOne, userTwo]) {
    await json(
      await page.request.post("/api/local-users", {
        data: { username, password: "secret123", is_global_admin: false },
      }),
    );
  }
  const folder = await json(
    await page.request.post("/api/folders", { data: { name: folderName } }),
  );
  const task = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E ACL Task ${suffix}`, folder_id: folder.id },
    }),
  );
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const viewerRole = roles.find((row) => row.name === "Viewer");
  const editorRole = roles.find((row) => row.name === "Editor");
  expect(viewerRole).toBeTruthy();
  expect(editorRole).toBeTruthy();

  const filler = Array.from({ length: 10 }, (_, index) => ({
    subject_type: "user" as const,
    subject_id: `e2e-acl-filler-${suffix}-${String(index).padStart(2, "0")}`,
    role_id: viewerRole!.id,
  }));
  const seededEntries = [
    ...filler,
    { subject_type: "user" as const, subject_id: userOne, role_id: viewerRole!.id },
    { subject_type: "team" as const, subject_id: String(team.id), role_id: viewerRole!.id },
  ];
  for (const path of [`/api/dags/${task.id}/acls`, `/api/folders/${folder.id}/acls`]) {
    const saved = await page.request.put(path, { data: { entries: seededEntries } });
    expect(saved.status(), await saved.text()).toBe(200);
  }

  // ---- Task access dialog ----
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("button", { name: "Access", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Task access" })).toBeVisible();
  await expectNoEffectControls(dialog);
  await expectScrollableList(dialog);
  await expect(dialog.getByText(teamName, { exact: true })).toBeVisible();
  await expect(dialog.getByText(String(team.id), { exact: true })).toHaveCount(0);
  await expect(dialog.getByTestId("access-entry-count")).toHaveText("12 entries");

  // Added users disappear from the picker so the same person cannot be added twice.
  const taskSubject = dialog.getByRole("combobox", { name: "ACL username" });
  await taskSubject.click();
  await taskSubject.fill(userOne);
  await expect(page.getByText("No matches")).toBeVisible();
  await taskSubject.fill(userTwo);
  await page.getByRole("option", { name: userTwo, exact: true }).click();
  await chooseOption(page, dialog.getByRole("combobox", { name: "New ACL role" }), "Editor");
  await dialog.getByRole("button", { name: "Add entry", exact: true }).click();
  await expect(dialog.getByText(userTwo, { exact: true })).toBeVisible();
  await expect(dialog.getByTestId("access-entry-count")).toHaveText("13 entries");

  // Teams already in the list are filtered out of the team picker.
  await chooseOption(page, dialog.getByRole("combobox", { name: "ACL subject type" }), "Team");
  const teamPicker = dialog.getByRole("combobox", { name: "ACL team", exact: true });
  await teamPicker.click();
  await teamPicker.fill(teamName);
  await expect(page.getByText("No matches")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add entry", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");

  // Search filters existing rows and reports no matches without losing other entries.
  const search = dialog.getByLabel("Search access entries");
  await search.fill(teamName);
  await expect(dialog.getByTestId("access-entry-row")).toHaveCount(1);
  await expect(dialog.getByTestId("access-entry-count")).toHaveText("1 of 13 entries");
  await search.fill("no-such-access-entry");
  await expect(dialog.getByText("No matching entries", { exact: true })).toBeVisible();
  await search.fill("");

  // Inline role edit persists after saving and reopening.
  await chooseOption(
    page,
    dialog.getByRole("combobox", { name: `Role for ${teamName}`, exact: true }),
    "Editor",
  );
  await dialog.getByRole("button", { name: "Save access", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Task access saved")).toBeVisible();
  const savedTaskAcl = await json(await page.request.get(`/api/dags/${task.id}/acls`));
  const savedTeamRow = savedTaskAcl.entries.find(
    (entry: { subject_type: string; subject_id: string }) =>
      entry.subject_type === "team" && entry.subject_id === String(team.id),
  );
  expect(savedTeamRow.role_id).toBe(editorRole!.id);
  expect(savedTeamRow.subject_label).toBe(teamName);
  expect("effect" in savedTeamRow).toBe(false);
  expect(
    savedTaskAcl.entries.some(
      (entry: { subject_type: string; subject_id: string; role_id: number }) =>
        entry.subject_type === "user" &&
        entry.subject_id === userTwo &&
        entry.role_id === editorRole!.id,
    ),
  ).toBe(true);

  await page.getByRole("button", { name: "Access", exact: true }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Task access" })).toBeVisible();
  await dialog.getByLabel("Search access entries").fill(teamName);
  await expect(
    dialog.getByRole("combobox", { name: `Role for ${teamName}`, exact: true }),
  ).toContainText("Editor");
  // Removing a filtered row keeps the entries that were hidden by the filter.
  await dialog.getByRole("button", { name: `Remove ${teamName}` }).click();
  await dialog.getByLabel("Search access entries").fill("");
  await expect(dialog.getByTestId("access-entry-row")).toHaveCount(12);
  await expect(dialog.getByText(userTwo, { exact: true })).toBeVisible();
  await expect(dialog.getByText(teamName, { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // ---- Admin -> Folders -> Access uses the same dialog ----
  await page.goto("/admin?tab=folders");
  await page.getByLabel("Search folders").fill(folderName);
  const folderRow = page.getByRole("row").filter({ hasText: folderName });
  await expect(folderRow).toBeVisible();
  await folderRow.getByRole("button", { name: `Actions for ${folderName}` }).click();
  await page.getByRole("menuitem", { name: "Access", exact: true }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Access · ${folderName}` })).toBeVisible();
  await expectNoEffectControls(dialog);
  await expectScrollableList(dialog);
  await expect(dialog.getByText(teamName, { exact: true })).toBeVisible();
  await expect(dialog.getByText(String(team.id), { exact: true })).toHaveCount(0);
  await expect(dialog.getByTestId("access-entry-count")).toHaveText("12 entries");

  const folderSearch = dialog.getByLabel("Search access entries");
  await folderSearch.fill(teamName);
  await expect(dialog.getByTestId("access-entry-row")).toHaveCount(1);
  await folderSearch.fill("no-such-access-entry");
  await expect(dialog.getByText("No matching entries", { exact: true })).toBeVisible();
  await folderSearch.fill("");

  // Add userTwo, change the team role inline, and save.
  const folderSubject = dialog.getByRole("combobox", { name: "ACL username" });
  await folderSubject.click();
  await folderSubject.fill(userTwo);
  await page.getByRole("option", { name: userTwo, exact: true }).click();
  await dialog.getByRole("button", { name: "Add entry", exact: true }).click();
  await expect(dialog.getByTestId("access-entry-count")).toHaveText("13 entries");
  await chooseOption(
    page,
    dialog.getByRole("combobox", { name: `Role for ${teamName}`, exact: true }),
    "Editor",
  );
  await dialog.getByRole("button", { name: "Save access", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Folder access saved")).toBeVisible();

  // Reopen: the inline role and the added user persisted.
  await folderRow.getByRole("button", { name: `Actions for ${folderName}` }).click();
  await page.getByRole("menuitem", { name: "Access", exact: true }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Access · ${folderName}` })).toBeVisible();
  await dialog.getByLabel("Search access entries").fill(teamName);
  await expect(
    dialog.getByRole("combobox", { name: `Role for ${teamName}`, exact: true }),
  ).toContainText("Editor");
  await dialog.getByLabel("Search access entries").fill("");
  await expect(dialog.getByText(userTwo, { exact: true })).toBeVisible();
  const savedFolderAcl = await json(await page.request.get(`/api/folders/${folder.id}/acls`));
  expect(
    savedFolderAcl.entries.some(
      (entry: { subject_type: string; subject_id: string; role_id: number }) =>
        entry.subject_type === "team" &&
        entry.subject_id === String(team.id) &&
        entry.role_id === editorRole!.id,
    ),
  ).toBe(true);
  expect(
    savedFolderAcl.entries.some(
      (entry: { subject_type: string; subject_id: string }) =>
        entry.subject_type === "user" && entry.subject_id === userTwo,
    ),
  ).toBe(true);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

  expect(errors).toEqual([]);
});
