import { expect, test, type Page } from "@playwright/test";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill(username);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function adminLogin(page: Page) {
  await signIn(page, ADMIN_USERNAME, ADMIN_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
}

async function json(response: import("@playwright/test").APIResponse) {
  expect(
    response.ok(),
    `${response.url()} ${response.status()} ${await response.text()}`,
  ).toBeTruthy();
  return response.json();
}

async function logOut(page: Page) {
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect
    .poll(async () => (await page.context().cookies()).some((cookie) => cookie.name === "session"))
    .toBe(false);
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
  await expect(page.getByRole("heading", { name: "Admin", exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Teams" }).click();
  await page.getByLabel("Search teams").fill(seedData.teamName);
  const teamRow = page.getByRole("row").filter({ hasText: seedData.teamName });
  await expect(teamRow).toBeVisible();
  await teamRow.getByRole("button", { name: `Actions for ${seedData.teamName}` }).click();
  await page.getByRole("menuitem", { name: "Manage members", exact: true }).click();
  const membersDialog = page.getByRole("dialog");
  await expect(membersDialog.getByText(`e2e-ldap-pre-${seedData.suffix}`)).toBeVisible();
  await membersDialog.getByRole("button", { name: "Done" }).click();
  await expect(membersDialog).toBeHidden();

  await page.getByRole("tab", { name: "Roles" }).click();
  await page.getByLabel("Search roles").fill("Operator");
  await expect(page.getByText("Operator", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("System", { exact: false }).first()).toBeVisible();

  await page.getByRole("tab", { name: "Folders" }).click();
  await page.getByLabel("Search folders").fill(`E2E folder ${seedData.suffix}`);
  await expect(page.getByText(`E2E folder ${seedData.suffix}`)).toBeVisible();

  await page.goto("/tasks");
  await page.getByRole("link", { name: `E2E folder task ${seedData.suffix}` }).click();
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  await page.getByRole("button", { name: "Access" }).click();
  await expect(page.getByText("Task access")).toBeVisible();
  await expect(page.getByText("No task entries. Folder access still applies.")).toBeVisible();
  await page.getByRole("button", { name: "Save access" }).click();

  expect(errors).toEqual([]);
});

test("restricted viewer sees only the granted task and no action buttons", async ({ page }) => {
  const errors = watchErrors(page);
  await adminLogin(page);
  const seedData = await seed(page);
  await logOut(page);

  await signIn(page, seedData.viewer, seedData.viewerPassword);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/tasks");
  await expect(
    page.getByRole("link", { name: `E2E folder task ${seedData.suffix}` }),
  ).toBeVisible();
  await expect(page.getByText(`E2E loose task ${seedData.suffix}`)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Design" })).toHaveCount(0);
  await expect(page.getByTestId("explorer-new-menu-trigger")).toHaveCount(0);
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
  await logOut(page);

  await signIn(page, seedData.teamAdmin, seedData.teamAdminPassword);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/admin");
  await expect(page.getByText("Team administration")).toBeVisible();
  await page.getByLabel("Search teams").fill(seedData.teamName);
  await expect(page.getByText(seedData.teamName)).toBeVisible();
  await expect(page.getByRole("tab", { name: "Roles" })).toHaveCount(0);
  await page.goto("/tasks");
  await expect(page.getByTestId("explorer-new-menu-trigger")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);
  await page.goto("/admin");
  await page
    .getByRole("row")
    .filter({ hasText: seedData.teamName })
    .getByRole("button", { name: `Actions for ${seedData.teamName}` })
    .click();
  await page.getByRole("menuitem", { name: "Manage members", exact: true }).click();
  const membersDialog = page.getByRole("dialog");
  await membersDialog.getByLabel(`Add member to ${seedData.teamName}`).fill(`e2e-new-${seedData.suffix}`);
  await membersDialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(membersDialog.getByText(`e2e-new-${seedData.suffix}`)).toBeVisible();
  await membersDialog.getByRole("button", { name: "Done" }).click();

  expect(errors).toEqual([]);
});


test("folder editor can create a task only in its own folder", async ({ page }) => {
  const errors = watchErrors(page);
  await adminLogin(page);
  const seedData = await seed(page);
  await logOut(page);

  await signIn(page, seedData.folderEditor, seedData.folderEditorPassword);
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/tasks");
  await expect(page.getByTestId("explorer-new-menu-trigger")).toBeVisible();

  await page.getByTestId("explorer-new-menu-trigger").click();
  await expect(page.getByRole("menuitem", { name: /New task/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Import JSON/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /New folder/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: /New task/ }).click();
  const folderSelect = page.getByLabel("Task folder");
  await expect(folderSelect).toBeVisible();
  await folderSelect.click();
  const options = await page.getByRole("option").allTextContents();
  expect(options).toEqual([`E2E folder ${seedData.suffix}`]);
  await page.getByRole("option", { name: `E2E folder ${seedData.suffix}` }).click();

  await page.getByPlaceholder("Task name").fill(`E2E created by editor ${seedData.suffix}`);
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/tasks\/\d+\?tab=design$/);
  await expect(page.getByText(`E2E created by editor ${seedData.suffix}`).first()).toBeVisible();

  expect(errors).toEqual([]);
});

async function seedConnectionFixtures(page: Page, suffix: string) {
  const source = await page.request.post("/api/data-sources", {
    data: {
      name: `E2E warehouse ${suffix}`,
      jdbc_url: "jdbc:postgresql://db.internal:5432/app",
      username: "db-user",
      password: "secret-db",
    },
  });
  expect(source.status()).toBe(201);
  const host = await page.request.post("/api/hosts", {
    data: {
      name: `E2E host ${suffix}`,
      hostname: "10.0.0.5",
      username: "ops",
      password: "secret-ssh",
    },
  });
  expect(host.status()).toBe(201);
  const http = await page.request.post("/api/http-connections", {
    data: {
      name: `E2E http ${suffix}`,
      base_url: "https://billing.internal/v1",
      username: "api-user",
      password: "secret-http",
    },
  });
  expect(http.status()).toBe(201);
  const smtp = await page.request.post("/api/smtp-connections", {
    data: {
      name: `E2E smtp ${suffix}`,
      host: "smtp.internal",
      port: 587,
      security: "starttls",
      username: "mailer",
      password: "secret-smtp",
      from_address: "ops@example.com",
    },
  });
  expect(smtp.status()).toBe(201);
  return {
    source: (await source.json()) as { id: number; name: string },
    host: (await host.json()) as { id: number; name: string },
    http: (await http.json()) as { id: number; name: string },
    smtp: (await smtp.json()) as { id: number; name: string },
  };
}

async function putFolderAcl(
  page: Page,
  folderId: number,
  entries: Array<{ subject_id: string; role_id: number }>,
) {
  const saved = await page.request.put(`/api/folders/${folderId}/acls`, {
    data: {
      entries: entries.map((entry) => ({
        subject_type: "user",
        subject_id: entry.subject_id,
        role_id: entry.role_id,
        effect: "allow",
      })),
    },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
}

async function putTaskAcl(
  page: Page,
  taskId: number,
  entries: Array<{ subject_id: string; role_id: number }>,
) {
  const saved = await page.request.put(`/api/dags/${taskId}/acls`, {
    data: {
      entries: entries.map((entry) => ({
        subject_type: "user",
        subject_id: entry.subject_id,
        role_id: entry.role_id,
        effect: "allow",
      })),
    },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
}

function connectionNodesDefinition() {
  return {
    nodes: [
      {
        id: "sql",
        display_name: "SQL",
        operator: "sql_execute",
        config: { data_source: "", sql: "SELECT 1" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 80 },
      },
      {
        id: "ssh",
        display_name: "SSH",
        operator: "ssh",
        config: { host: "", command: "echo hi" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 80 },
      },
      {
        id: "http",
        display_name: "HTTP",
        operator: "http",
        config: { http_connection: "", method: "GET", path: "/" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 260 },
      },
      {
        id: "email",
        display_name: "Email",
        operator: "send_email",
        config: { smtp_connection: "", to: "ops@example.com", subject: "hi", body: "hi" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 260 },
      },
    ],
    edges: [],
    variables: [],
  };
}

test("editor reads connection references and only sees writable folder moves", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await adminLogin(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const connections = await seedConnectionFixtures(page, suffix);

  const writableA = await json(
    await page.request.post("/api/folders", { data: { name: `E2E writable A ${suffix}` } }),
  );
  const writableB = await json(
    await page.request.post("/api/folders", { data: { name: `E2E writable B ${suffix}` } }),
  );
  const readOnly = await json(
    await page.request.post("/api/folders", { data: { name: `E2E readonly ${suffix}` } }),
  );
  const taskName = `E2E editor connection task ${suffix}`;
  const task = await json(
    await page.request.post("/api/dags", {
      data: { name: taskName, folder_id: writableA.id },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${task.id}/draft`, {
      data: { definition: connectionNodesDefinition() },
    }),
  );
  const readOnlyTask = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E readonly folder task ${suffix}`, folder_id: readOnly.id },
    }),
  );

  const editor = `e2e-conn-editor-${suffix}`;
  const readOnlyOnlyEditor = `e2e-readonly-only-editor-${suffix}`;
  for (const username of [editor, readOnlyOnlyEditor]) {
    await json(
      await page.request.post("/api/local-users", {
        data: { username, password: "secret123", is_global_admin: false },
      }),
    );
  }
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const editorRole = roles.find((row) => row.name === "Editor");
  const viewerRole = roles.find((row) => row.name === "Viewer");
  expect(editorRole).toBeTruthy();
  expect(viewerRole).toBeTruthy();
  await putFolderAcl(page, writableA.id, [
    { subject_id: editor, role_id: editorRole!.id },
  ]);
  await putFolderAcl(page, writableB.id, [
    { subject_id: editor, role_id: editorRole!.id },
  ]);
  await putFolderAcl(page, readOnly.id, [
    { subject_id: editor, role_id: viewerRole!.id },
    { subject_id: readOnlyOnlyEditor, role_id: viewerRole!.id },
  ]);
  await putTaskAcl(page, readOnlyTask.id, [
    { subject_id: editor, role_id: editorRole!.id },
    { subject_id: readOnlyOnlyEditor, role_id: editorRole!.id },
  ]);
  await logOut(page);

  await signIn(page, editor, "secret123");
  await expect(page).toHaveURL(/\/$/);
  const me = await json(await page.request.get("/api/auth/me"));
  expect(me.can_read_connections).toBe(true);
  const sources = await json(await page.request.get("/api/data-sources"));
  expect(sources).toContainEqual({ id: connections.source.id, name: connections.source.name });
  for (const row of sources as Array<Record<string, unknown>>) {
    expect(Object.keys(row).sort()).toEqual(["id", "name"]);
  }
  const hosts = await json(await page.request.get("/api/hosts"));
  expect(hosts).toContainEqual({ id: connections.host.id, name: connections.host.name });
  for (const row of hosts as Array<Record<string, unknown>>) {
    expect(Object.keys(row).sort()).toEqual(["id", "name"]);
  }
  const httpRows = await json(await page.request.get("/api/http-connections"));
  expect(httpRows).toContainEqual({ id: connections.http.id, name: connections.http.name });
  for (const row of httpRows as Array<Record<string, unknown>>) {
    expect(Object.keys(row).sort()).toEqual(["id", "name"]);
  }
  const smtpRows = await json(await page.request.get("/api/smtp-connections"));
  expect(smtpRows).toContainEqual({ id: connections.smtp.id, name: connections.smtp.name });
  for (const row of smtpRows as Array<Record<string, unknown>>) {
    expect(Object.keys(row).sort()).toEqual(["id", "name"]);
  }

  // Navigation hides Connections and the management page stays forbidden.
  await expect(page.getByRole("link", { name: "Connections" })).toHaveCount(0);
  await page.goto("/connections");
  await expect(page.getByText("This role cannot open this page")).toBeVisible();

  // Task settings for a writable task offers only writable folders, never No folder.
  await page.goto(`/tasks/${task.id}?tab=design`);
  await page.getByRole("button", { name: "Task settings" }).click();
  const writableSelect = page.getByRole("combobox", { name: "Folder" });
  await expect(writableSelect).toContainText(`E2E writable A ${suffix}`);
  await writableSelect.click();
  const writableOptions = await page.getByRole("option").allTextContents();
  expect(writableOptions).toEqual([
    `E2E writable A ${suffix}`,
    `E2E writable B ${suffix}`,
  ]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Cancel" }).click();

  // Task settings keeps a read-only current folder selected and offers writable targets.
  await page.goto(`/tasks/${readOnlyTask.id}?tab=design`);
  await page.getByRole("button", { name: "Task settings" }).click();
  const folderSelect = page.getByRole("combobox", { name: "Folder" });
  await expect(folderSelect).toContainText(`E2E readonly ${suffix} (read-only)`);
  await expect(
    page.getByText("This task is in a folder you cannot edit. Choose a writable folder to move it."),
  ).toBeVisible();
  await folderSelect.click();
  const folderOptions = await page.getByRole("option").allTextContents();
  expect(folderOptions).toEqual([
    `E2E readonly ${suffix} (read-only)`,
    `E2E writable A ${suffix}`,
    `E2E writable B ${suffix}`,
  ]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Cancel" }).click();

  // Every connection-dependent node lists the read-only references and saves/publishes.
  await page.goto(`/tasks/${task.id}/design`);
  const pickers: Array<[string, string, string]> = [
    ["sql", "Data source", connections.source.name],
    ["ssh", "Host", connections.host.name],
    ["http", "HTTP connection", connections.http.name],
    ["email", "SMTP connection", connections.smtp.name],
  ];
  for (const [nodeId, fieldLabel, optionName] of pickers) {
    await page.locator(`.react-flow__node[data-id="${nodeId}"]`).click();
    await expect(page.getByRole("tab", { name: "Config" })).toBeVisible();
    const field = page
      .locator(".inspector-field")
      .filter({ has: page.locator(".inspector-label", { hasText: fieldLabel }) })
      .first();
    await field.getByRole("combobox").click();
    await expect(page.getByRole("option", { name: optionName, exact: true })).toBeVisible();
    await page.getByRole("option", { name: optionName, exact: true }).click();
    await expect(field.getByRole("combobox")).toHaveValue(optionName);
  }
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.getByRole("button", { name: "Publish version" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Publish v\d+$/ }).click();
  await expect(page.getByText("Published v1")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Run v1 now" })).toBeVisible();
  const published = await json(await page.request.get(`/api/dags/${task.id}/versions`));
  expect(published.length).toBe(1);

  // A task-level editor with no writable folder sees the no-target hint.
  await logOut(page);
  await signIn(page, readOnlyOnlyEditor, "secret123");
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`/tasks/${readOnlyTask.id}?tab=design`);
  await page.getByRole("button", { name: "Task settings" }).click();
  const lockedFolderSelect = page.getByRole("combobox", { name: "Folder" });
  await expect(lockedFolderSelect).toContainText(`E2E readonly ${suffix} (read-only)`);
  await expect(
    page.getByText(
      "This task is in a read-only folder and you have no writable folders to move it to.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText("This task is in a folder you cannot edit. Choose a writable folder to move it."),
  ).toHaveCount(0);
  await lockedFolderSelect.click();
  expect(await page.getByRole("option").allTextContents()).toEqual([
    `E2E readonly ${suffix} (read-only)`,
  ]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(errors).toEqual([]);
});

test("editor with limited permissions does not see publish or trigger actions", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await adminLogin(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const folder = await json(
    await page.request.post("/api/folders", { data: { name: `E2E atomic folder ${suffix}` } }),
  );
  const taskName = `E2E atomic task ${suffix}`;
  const task = await json(
    await page.request.post("/api/dags", {
      data: { name: taskName, folder_id: folder.id },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${task.id}/draft`, {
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
              position: { x: 40, y: 80 },
            },
            {
              id: "bash",
              display_name: "Bash",
              operator: "bash",
              config: { command: "echo hi" },
              pass_output_to_downstream: false,
              inputs: [],
              position: { x: 320, y: 80 },
            },
          ],
          edges: [{ source: "start", target: "bash" }],
          variables: [],
        },
      },
    }),
  );
  const drafterFolder = await json(
    await page.request.post("/api/folders", {
      data: { name: `E2E atomic drafter folder ${suffix}` },
    }),
  );
  const drafterTask = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E atomic drafter task ${suffix}`, folder_id: drafterFolder.id },
    }),
  );
  await json(
    await page.request.put(`/api/dags/${drafterTask.id}/draft`, {
      data: { definition: (await (await page.request.get(`/api/dags/${task.id}/draft`)).json()).definition },
    }),
  );
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  expect(roles.some((row) => row.name === "Viewer")).toBeTruthy();
  const publishOnly = await json(
    await page.request.post("/api/roles", {
      data: {
        name: `E2E Publisher ${suffix}`,
        permissions: ["task.view", "task.edit", "task.publish"],
      },
    }),
  );
  const editOnly = await json(
    await page.request.post("/api/roles", {
      data: {
        name: `E2E Draft Only ${suffix}`,
        permissions: ["task.view", "task.edit"],
      },
    }),
  );
  const publisher = `e2e-publisher-${suffix}`;
  const drafter = `e2e-drafter-${suffix}`;
  for (const username of [publisher, drafter]) {
    await json(
      await page.request.post("/api/local-users", {
        data: { username, password: "secret123", is_global_admin: false },
      }),
    );
  }
  await putFolderAcl(page, folder.id, [
    { subject_id: publisher, role_id: publishOnly.id },
  ]);
  await putFolderAcl(page, drafterFolder.id, [
    { subject_id: drafter, role_id: editOnly.id },
  ]);
  await logOut(page);

  await signIn(page, publisher, "secret123");
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`/tasks/${task.id}/design`);
  await expect(page.getByRole("button", { name: "Publish version" })).toBeVisible();
  await page.getByRole("button", { name: "Publish version" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /^Publish v\d+$/ }).click();
  await expect(page.getByText("Published v1")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Run v1 now" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Run now" })).toHaveCount(0);
  await logOut(page);

  await signIn(page, drafter, "secret123");
  await expect(page).toHaveURL(/\/$/);
  await page.goto(`/tasks/${drafterTask.id}/design`);
  await expect(page.getByRole("button", { name: "Publish version" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save draft" })).toBeVisible();
  await page.locator('.react-flow__node[data-id="bash"]').click();
  await page.getByPlaceholder("Defaults to operator type").fill("Changed");
  await page.getByRole("link", { name: "Tasks" }).click();
  await expect(page.getByText("Leave this page?")).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish & leave", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save draft & leave", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stay", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stay", exact: true }).click();
  expect(errors).toEqual([]);
});
