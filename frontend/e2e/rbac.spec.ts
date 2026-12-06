import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("LDAP user or local admin").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function adminLogin(page: Page) {
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
}

type Seed = {
  suffix: string;
  folderId: number;
  folderTask: number;
  looseTask: number;
  viewer: string;
  viewerPassword: string;
  folderEditor: string;
  folderEditorPassword: string;
  teamAdmin: string;
  teamAdminPassword: string;
  teamId: number;
  teamName: string;
};

async function seed(page: Page): Promise<Seed> {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const json = async (response: import("@playwright/test").APIResponse) => {
    expect(response.ok(), `${response.url()} ${response.status()} ${await response.text()}`).toBeTruthy();
    return response.json();
  };

  const folder = await json(
    await page.request.post("/api/folders", { data: { name: `E2E folder ${suffix}` } }),
  );
  const folderTask = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E folder task ${suffix}`, folder_id: folder.id },
    }),
  );
  const looseTask = await json(
    await page.request.post("/api/dags", { data: { name: `E2E loose task ${suffix}` } }),
  );
  const definition = {
    nodes: [
      {
        id: "n",
        display_name: "n",
        operator: "bash",
        config: { command: "true" },
      },
    ],
    edges: [],
  };
  await json(
    await page.request.post(`/api/dags/${folderTask.id}/versions`, {
      data: { definition },
    }),
  );
  await json(
    await page.request.post(`/api/dags/${looseTask.id}/versions`, {
      data: { definition },
    }),
  );

  const viewer = `e2e-viewer-${suffix}`;
  const folderEditor = `e2e-foldereditor-${suffix}`;
  const teamAdmin = `e2e-teamadmin-${suffix}`;
  await json(
    await page.request.post("/api/local-users", {
      data: { username: viewer, password: "secret123", is_global_admin: false },
    }),
  );
  await json(
    await page.request.post("/api/local-users", {
      data: { username: folderEditor, password: "secret123", is_global_admin: false },
    }),
  );
  await json(
    await page.request.post("/api/local-users", {
      data: { username: teamAdmin, password: "secret123", is_global_admin: false },
    }),
  );

  const roles = await json(await page.request.get("/api/roles"));
  const viewerRole = (roles as Array<{ id: number; name: string }>).find(
    (row) => row.name === "Viewer",
  );
  const editorRole = (roles as Array<{ id: number; name: string }>).find(
    (row) => row.name === "Editor",
  );
  expect(viewerRole).toBeTruthy();
  expect(editorRole).toBeTruthy();
  await json(
    await page.request.put(`/api/folders/${folder.id}/acls`, {
      data: {
        entries: [
          {
            subject_type: "user",
            subject_id: viewer,
            role_id: viewerRole!.id,
            effect: "allow",
          },
          {
            subject_type: "user",
            subject_id: folderEditor,
            role_id: editorRole!.id,
            effect: "allow",
          },
        ],
      },
    }),
  );

  const teamName = `E2E team ${suffix}`;
  const team = await json(
    await page.request.post("/api/teams", { data: { name: teamName } }),
  );
  await json(
    await page.request.post(`/api/teams/${team.id}/members`, {
      data: { username: teamAdmin, is_team_admin: true },
    }),
  );
  await json(
    await page.request.post(`/api/teams/${team.id}/members`, {
      data: { username: `e2e-ldap-pre-${suffix}` },
    }),
  );

  return {
    suffix,
    folderId: folder.id,
    folderTask: folderTask.id,
    looseTask: looseTask.id,
    viewer,
    viewerPassword: "secret123",
    folderEditor,
    folderEditorPassword: "secret123",
    teamAdmin,
    teamAdminPassword: "secret123",
    teamId: team.id,
    teamName,
  };
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`);
  });
  return errors;
}

test("admin manages teams, roles, folders and task access", async ({ page }) => {
  const errors = watchErrors(page);
  await adminLogin(page);
  const seedData = await seed(page);

  await page.goto("/admin");
  await expect(page.getByText("Strict allow-list", { exact: false })).toBeVisible();

  await page.getByRole("tab", { name: "Teams" }).click();
  await expect(page.getByText(seedData.teamName)).toBeVisible();
  await expect(page.getByText(`e2e-ldap-pre-${seedData.suffix}`)).toBeVisible();

  await page.getByRole("tab", { name: "Roles" }).click();
  await expect(page.getByText("Operator", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("System", { exact: false }).first()).toBeVisible();

  await page.getByRole("tab", { name: "Folders" }).click();
  await expect(page.getByText(`E2E folder ${seedData.suffix}`)).toBeVisible();

  await page.goto("/tasks");
  const row = page.getByRole("row", { name: new RegExp(`E2E folder task ${seedData.suffix}`) });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: /More actions/ }).click();
  await page.getByRole("menuitem", { name: "Access" }).click();
  await expect(page.getByText("Task access")).toBeVisible();
  await expect(page.getByText("No task entries. Folder access still applies.")).toBeVisible();
  await page.getByRole("button", { name: "Save access" }).click();

  expect(errors).toEqual([]);
});

test("restricted viewer sees only the granted task and no action buttons", async ({ page }) => {
  const errors = watchErrors(page);
  await adminLogin(page);
  const seedData = await seed(page);
  await page.getByRole("button", { name: "Log out" }).click();
  // Let the logout round trip finish so a late 401 cannot land in the next session.
  await expect(page).toHaveURL(/\/login$/);

  await signIn(page, seedData.viewer, seedData.viewerPassword);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/tasks");
  await expect(
    page.getByRole("link", { name: `E2E folder task ${seedData.suffix}` }),
  ).toBeVisible();
  await expect(page.getByText(`E2E loose task ${seedData.suffix}`)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Design" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);

  await page.goto("/admin");
  await expect(page.getByText("This role cannot open this page")).toBeVisible();

  await page.goto("/tasks");
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  expect(errors).toEqual([]);
});

test("team admin manages own members but not access settings", async ({ page }) => {
  const errors = watchErrors(page);
  await adminLogin(page);
  const seedData = await seed(page);
  await page.getByRole("button", { name: "Log out" }).click();
  // Let the logout round trip finish so a late 401 cannot land in the next session.
  await expect(page).toHaveURL(/\/login$/);

  await signIn(page, seedData.teamAdmin, seedData.teamAdminPassword);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/admin");
  await expect(page.getByText("Team administration")).toBeVisible();
  await expect(page.getByText(seedData.teamName)).toBeVisible();
  await expect(page.getByRole("tab", { name: "Roles" })).toHaveCount(0);
  await page.goto("/tasks");
  await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);
  await page.goto("/admin");
  await page.getByLabel(`Add member to ${seedData.teamName}`).fill(`e2e-new-${seedData.suffix}`);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText(`e2e-new-${seedData.suffix}`)).toBeVisible();

  expect(errors).toEqual([]);
});


test("folder editor can create a task only in its own folder", async ({ page }) => {
  const errors = watchErrors(page);
  await adminLogin(page);
  const seedData = await seed(page);
  await page.getByRole("button", { name: "Log out" }).click();
  // Let the logout round trip finish so a late 401 cannot land in the next session.
  await expect(page).toHaveURL(/\/login$/);

  await signIn(page, seedData.folderEditor, seedData.folderEditorPassword);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/tasks");
  await expect(page.getByRole("button", { name: "New task" })).toBeVisible();

  await page.getByRole("button", { name: "New task" }).click();
  const folderSelect = page.getByLabel("Task folder");
  await expect(folderSelect).toBeVisible();
  const options = await folderSelect.locator("option").allTextContents();
  const folderOptions = options.filter((label) => label !== "Select a folder");
  expect(folderOptions).toEqual([`E2E folder ${seedData.suffix}`]);
  expect(options).not.toContain("No folder");

  await page.getByPlaceholder("Task name").fill(`E2E created by editor ${seedData.suffix}`);
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/tasks\/\d+\/design$/);
  await expect(page.getByText(`E2E created by editor ${seedData.suffix}`).first()).toBeVisible();

  expect(errors).toEqual([]);
});
