import { expect, test, type Page } from "@playwright/test";
import { chooseSelect } from "./select";

const ADMIN_USERNAME = process.env.E2E_USERNAME ?? "admin";
const ADMIN_PASSWORD = process.env.E2E_PASSWORD ?? "change-me";
const EDITOR_PASSWORD = "secret123";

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

type ScopeFixtures = {
  suffix: string;
  teamA: { id: number; name: string };
  teamB: { id: number; name: string };
  editorA: string;
  editorB: string;
  memberAId: number;
  folderId: number;
  taskId: number;
  globalSource: { id: number; name: string };
  teamASource: { id: number; name: string };
  secondTeamASource: { id: number; name: string };
  globalHost: { id: number; name: string };
  teamAHost: { id: number; name: string };
  globalHttp: { id: number; name: string };
  teamAHttp: { id: number; name: string };
  globalSmtp: { id: number; name: string };
  teamASmtp: { id: number; name: string };
};

async function createUser(page: Page, username: string) {
  await json(
    await page.request.post("/api/local-users", {
      data: { username, password: EDITOR_PASSWORD, is_global_admin: false },
    }),
  );
}

async function folderEditorRoleId(page: Page): Promise<number> {
  const roles = (await json(await page.request.get("/api/roles"))) as Array<{
    id: number;
    name: string;
  }>;
  const editorRole = roles.find((row) => row.name === "Editor");
  expect(editorRole).toBeTruthy();
  return editorRole!.id;
}

async function grantFolderEditor(
  page: Page,
  folderId: number,
  usernames: string[],
  roleId: number,
) {
  const saved = await page.request.put(`/api/folders/${folderId}/acls`, {
    data: {
      entries: usernames.map((username) => ({
        subject_type: "user",
        subject_id: username,
        role_id: roleId,
        effect: "allow",
      })),
    },
  });
  expect(saved.ok(), await saved.text()).toBeTruthy();
}

async function seedScopeFixtures(page: Page): Promise<ScopeFixtures> {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const teamAName = `E2E Scope Team A ${suffix}`;
  const teamBName = `E2E Scope Team B ${suffix}`;
  const teamA = await json(await page.request.post("/api/teams", { data: { name: teamAName } }));
  const teamB = await json(await page.request.post("/api/teams", { data: { name: teamBName } }));
  const folder = await json(
    await page.request.post("/api/folders", { data: { name: `E2E Scope folder ${suffix}` } }),
  );
  const task = await json(
    await page.request.post("/api/dags", {
      data: { name: `E2E Scope task ${suffix}`, folder_id: folder.id },
    }),
  );

  const editorA = `e2e-scope-a-${suffix}`;
  const editorB = `e2e-scope-b-${suffix}`;
  await createUser(page, editorA);
  await createUser(page, editorB);
  await grantFolderEditor(page, folder.id, [editorA, editorB], await folderEditorRoleId(page));
  const memberA = await json(
    await page.request.post(`/api/teams/${teamA.id}/members`, {
      data: { username: editorA },
    }),
  );
  await json(
    await page.request.post(`/api/teams/${teamB.id}/members`, {
      data: { username: editorB },
    }),
  );

  const globalSource = {
    name: `E2E Scope Global DS ${suffix}`,
    jdbc_url: "jdbc:postgresql://db.internal:5432/app",
  };
  const teamASource = {
    name: `E2E Scope Team A DS ${suffix}`,
    jdbc_url: "jdbc:postgresql://team-a.internal:5432/app",
  };
  const secondTeamASource = {
    name: `E2E Scope Team A DS 2 ${suffix}`,
    jdbc_url: "jdbc:postgresql://team-a2.internal:5432/app",
  };

  // Admins create Global and Team A connections through the /connections page.
  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "Connections", level: 1 })).toBeVisible();
  const drawer = page.getByRole("dialog");

  await page.getByTestId("new-connection-trigger").click();
  await page.getByRole("menuitem", { name: "Data source" }).click();
  await expect(drawer.getByText("New data source")).toBeVisible();
  await drawer.getByLabel("Name", { exact: true }).fill(globalSource.name);
  await drawer.getByLabel(/^JDBC URL/).fill(globalSource.jdbc_url);
  await expect(drawer.getByRole("combobox", { name: "Team scope" })).toContainText(
    "Global (all editors)",
  );
  await drawer.getByRole("button", { name: "Create" }).click();
  await page.getByLabel("Search connections").fill(globalSource.name);
  await expect(
    page.getByRole("row").filter({ hasText: globalSource.name }),
  ).toContainText("Global");

  await page.getByTestId("new-connection-trigger").click();
  await page.getByRole("menuitem", { name: "Data source" }).click();
  await expect(drawer.getByText("New data source")).toBeVisible();
  await drawer.getByLabel("Name", { exact: true }).fill(teamASource.name);
  await drawer.getByLabel(/^JDBC URL/).fill(teamASource.jdbc_url);
  await chooseSelect(
    drawer.getByRole("combobox", { name: "Team scope" }),
    teamAName,
    { by: "label" },
  );
  await drawer.getByRole("button", { name: "Create" }).click();
  await page.getByLabel("Search connections").fill(teamASource.name);
  const teamARow = page.getByRole("row").filter({ hasText: teamASource.name });
  await expect(teamARow).toContainText(teamAName);

  // Editing shows the stored Team scope in the drawer.
  await teamARow.getByRole("button", { name: `Actions for ${teamASource.name}` }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(drawer.getByText("Edit data source")).toBeVisible();
  await expect(drawer.getByRole("combobox", { name: "Team scope" })).toContainText(teamAName);
  await drawer.getByRole("button", { name: "Cancel" }).click();

  const listedSources = (await json(await page.request.get("/api/data-sources"))) as Array<{
    id: number;
    name: string;
    team_id: number | null;
    team_name: string | null;
  }>;
  const createdGlobalSource = listedSources.find((row) => row.name === globalSource.name);
  const createdTeamASource = listedSources.find((row) => row.name === teamASource.name);
  expect(createdGlobalSource?.team_id).toBeNull();
  expect(createdGlobalSource?.team_name).toBeNull();
  expect(createdTeamASource?.team_id).toBe(teamA.id);
  expect(createdTeamASource?.team_name).toBe(teamAName);

  const secondSourceRow = await json(
    await page.request.post("/api/data-sources", {
      data: {
        name: secondTeamASource.name,
        jdbc_url: secondTeamASource.jdbc_url,
        team_id: teamA.id,
      },
    }),
  );
  const hostData = [
    { name: `E2E Scope Global Host ${suffix}`, hostname: "10.0.0.5" },
    { name: `E2E Scope Team A Host ${suffix}`, hostname: "10.0.0.6", team_id: teamA.id },
  ];
  const httpData = [
    { name: `E2E Scope Global HTTP ${suffix}`, base_url: "https://global.example.test/v1" },
    {
      name: `E2E Scope Team A HTTP ${suffix}`,
      base_url: "https://team-a.example.test/v1",
      team_id: teamA.id,
    },
  ];
  const smtpData = [
    {
      name: `E2E Scope Global SMTP ${suffix}`,
      host: "smtp.global.example.test",
      port: 587,
      security: "starttls",
      from_address: "global@example.test",
    },
    {
      name: `E2E Scope Team A SMTP ${suffix}`,
      host: "smtp.team-a.example.test",
      port: 587,
      security: "starttls",
      from_address: "team-a@example.test",
      team_id: teamA.id,
    },
  ];
  const globalHost = await json(await page.request.post("/api/hosts", { data: hostData[0] }));
  const teamAHost = await json(await page.request.post("/api/hosts", { data: hostData[1] }));
  const globalHttp = await json(
    await page.request.post("/api/http-connections", { data: httpData[0] }),
  );
  const teamAHttp = await json(
    await page.request.post("/api/http-connections", { data: httpData[1] }),
  );
  const globalSmtp = await json(
    await page.request.post("/api/smtp-connections", { data: smtpData[0] }),
  );
  const teamASmtp = await json(
    await page.request.post("/api/smtp-connections", { data: smtpData[1] }),
  );

  // The Hosts filter shows the Scope column for API-created connections too.
  await page.getByTestId("connections-filter-bar").getByLabel("Type filter").click();
  await page.locator('[role="option"][data-value="hosts"]').click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByLabel("Search connections").fill(hostData[1].name);
  const scopedHostRow = page.getByRole("row").filter({ hasText: hostData[1].name });
  await expect(scopedHostRow).toBeVisible();
  await expect(scopedHostRow).toContainText(teamAName);

  return {
    suffix,
    teamA: { id: teamA.id, name: teamAName },
    teamB: { id: teamB.id, name: teamBName },
    editorA,
    editorB,
    memberAId: memberA.id,
    folderId: folder.id,
    taskId: task.id,
    globalSource: { id: createdGlobalSource!.id, name: globalSource.name },
    teamASource: { id: createdTeamASource!.id, name: teamASource.name },
    secondTeamASource: { id: secondSourceRow.id, name: secondTeamASource.name },
    globalHost: { id: globalHost.id, name: hostData[0].name },
    teamAHost: { id: teamAHost.id, name: hostData[1].name },
    globalHttp: { id: globalHttp.id, name: httpData[0].name },
    teamAHttp: { id: teamAHttp.id, name: httpData[1].name },
    globalSmtp: { id: globalSmtp.id, name: smtpData[0].name },
    teamASmtp: { id: teamASmtp.id, name: smtpData[1].name },
  };
}

type ConnectionNode = {
  id: string;
  display_name: string;
  operator: string;
  config: Record<string, string | number | boolean>;
  pass_output_to_downstream: boolean;
  inputs: unknown[];
  position: { x: number; y: number };
};

function connectionNodesDefinition(
  source: string | number,
  host: string | number,
  http: string | number,
  smtp: string | number,
): { nodes: ConnectionNode[]; edges: unknown[]; variables: unknown[] } {
  return {
    nodes: [
      {
        id: "sql",
        display_name: "SQL",
        operator: "sql_execute",
        config: { data_source: String(source), sql: "SELECT 1" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 80 },
      },
      {
        id: "ssh",
        display_name: "SSH",
        operator: "ssh",
        config: { host: String(host), command: "echo hi" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 80 },
      },
      {
        id: "http",
        display_name: "HTTP",
        operator: "http",
        config: { http_connection: String(http), method: "GET", path: "/" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 260 },
      },
      {
        id: "email",
        display_name: "Email",
        operator: "send_email",
        config: {
          smtp_connection: String(smtp),
          to: "ops@example.com",
          subject: "hi",
          body: "hi",
        },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 360, y: 260 },
      },
      {
        id: "shell",
        display_name: "Shell",
        operator: "bash",
        config: { command: "echo old" },
        pass_output_to_downstream: false,
        inputs: [],
        position: { x: 40, y: 440 },
      },
    ],
    edges: [],
    variables: [],
  };
}

async function listNames(
  page: Page,
  path: string,
): Promise<{ names: string[]; rows: Array<Record<string, unknown>> }> {
  const response = await page.request.get(path);
  expect(response.status(), `${path} ${await response.text()}`).toBe(200);
  const rows = (await response.json()) as Array<Record<string, unknown>>;
  for (const row of rows) {
    expect(Object.keys(row).sort()).toEqual(["id", "name"]);
  }
  return { names: rows.map((row) => String(row.name)), rows };
}

function ourNames(names: string[], suffix: string): string[] {
  return names.filter((name) => name.includes(suffix)).sort();
}

async function pickerOptions(
  page: Page,
  nodeId: string,
  fieldLabel: string,
  expectedOption: string,
): Promise<string[]> {
  await page.locator(`.react-flow__node[data-id="${nodeId}"]`).click();
  await expect(page.getByRole("tab", { name: "Config" })).toBeVisible();
  const field = page
    .locator(".inspector-field")
    .filter({ has: page.locator(".inspector-label", { hasText: fieldLabel }) })
    .first();
  await field.getByRole("combobox").click();
  await expect(page.getByRole("option", { name: expectedOption, exact: true })).toBeVisible();
  const names = (await page.getByRole("option").allTextContents()).map((name) => name.trim());
  await page.keyboard.press("Escape");
  return names;
}

test("connection team scope keeps an existing team and explains the fallback when teams fail", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await adminLogin(page);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const team = await json(
    await page.request.post("/api/teams", { data: { name: `E2E Hint Team ${suffix}` } }),
  );
  const globalName = `E2E Hint Global DS ${suffix}`;
  const scopedName = `E2E Hint Scoped DS ${suffix}`;
  await json(
    await page.request.post("/api/data-sources", {
      data: { name: globalName, jdbc_url: "jdbc:postgresql://db.internal:5432/app" },
    }),
  );
  await json(
    await page.request.post("/api/data-sources", {
      data: {
        name: scopedName,
        jdbc_url: "jdbc:postgresql://team.internal:5432/app",
        team_id: team.id,
      },
    }),
  );

  await page.route("**/api/teams", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ detail: "Teams unavailable" }),
    });
  });
  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "Connections", level: 1 })).toBeVisible();
  const drawer = page.getByRole("dialog");

  // New connection: no existing team binding, so only Global is selectable.
  await page.getByTestId("new-connection-trigger").click();
  await page.getByRole("menuitem", { name: "Data source" }).click();
  await expect(drawer.getByText("New data source")).toBeVisible();
  await expect(
    drawer.getByText(
      "Teams could not be loaded (Teams unavailable). Only Global is available.",
      { exact: true },
    ),
  ).toBeVisible();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();

  // Existing Global connection: same fallback message.
  await page.getByLabel("Search connections").fill(globalName);
  const globalRow = page.getByRole("row").filter({ hasText: globalName });
  await expect(globalRow).toBeVisible();
  await globalRow.getByRole("button", { name: `Actions for ${globalName}` }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(drawer.getByText("Edit data source")).toBeVisible();
  await expect(
    drawer.getByText(
      "Teams could not be loaded (Teams unavailable). Only Global is available.",
      { exact: true },
    ),
  ).toBeVisible();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();

  // Existing Team #N connection: keeps the binding and explains both options.
  await page.getByLabel("Search connections").fill(scopedName);
  const scopedRow = page.getByRole("row").filter({ hasText: scopedName });
  await expect(scopedRow).toBeVisible();
  await scopedRow.getByRole("button", { name: `Actions for ${scopedName}` }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(drawer.getByText("Edit data source")).toBeVisible();
  await expect(drawer.getByRole("combobox", { name: "Team scope" })).toContainText(
    `Team #${team.id}`,
  );
  await expect(
    drawer.getByText(
      "Teams could not be loaded (Teams unavailable). You can keep the current team or switch to Global.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(drawer.getByText("Only Global is available.", { exact: false })).toHaveCount(0);
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});

test("connection team scope filters lists and Design pickers and revokes removed members", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const errors = watchErrors(page);
  await adminLogin(page);
  const data = await seedScopeFixtures(page);

  // A global draft binds all four connection kinds so Design can render them.
  // Each editor opens its own task so one user's design lease cannot make the
  // next user a read-only spectator on the same canvas.
  const globalDefinition = connectionNodesDefinition(
    data.globalSource.id,
    data.globalHost.id,
    data.globalHttp.id,
    data.globalSmtp.id,
  );
  const taskFor = async (label: string): Promise<number> => {
    const created = await json(
      await page.request.post("/api/dags", {
        data: { name: `E2E Scope ${label} ${data.suffix}`, folder_id: data.folderId },
      }),
    );
    await json(
      await page.request.put(`/api/dags/${created.id}/draft`, {
        data: { definition: globalDefinition },
      }),
    );
    return created.id as number;
  };
  const taskForEditorA = data.taskId;
  const taskForEditorB = await taskFor("design B");
  const taskAfterRemoval = await taskFor("design after removal");
  await json(
    await page.request.put(`/api/dags/${taskForEditorA}/draft`, {
      data: { definition: globalDefinition },
    }),
  );

  // Team A editor sees Global and Team A connections across all four lists.
  await logOut(page);
  await signIn(page, data.editorA, EDITOR_PASSWORD);
  await expect(page).toHaveURL(/\/$/);

  const globalAndTeamA: Array<[string, string, string]> = [
    ["/api/data-sources", data.globalSource.name, data.teamASource.name],
    ["/api/hosts", data.globalHost.name, data.teamAHost.name],
    ["/api/http-connections", data.globalHttp.name, data.teamAHttp.name],
    ["/api/smtp-connections", data.globalSmtp.name, data.teamASmtp.name],
  ];
  for (const [path, globalName, teamAName] of globalAndTeamA) {
    const { names } = await listNames(page, path);
    expect(names).toContain(globalName);
    expect(names).toContain(teamAName);
    const expected =
      path === "/api/data-sources"
        ? [globalName, teamAName, data.secondTeamASource.name]
        : [globalName, teamAName];
    expect(ourNames(names, data.suffix)).toEqual(expected.sort());
  }

  await page.goto(`/tasks/${taskForEditorA}/design`);
  for (const [nodeId, label, expected, extra] of [
    ["sql", "Data source", data.globalSource.name, data.teamASource.name],
    ["ssh", "Host", data.globalHost.name, data.teamAHost.name],
    ["http", "HTTP connection", data.globalHttp.name, data.teamAHttp.name],
    ["email", "SMTP connection", data.globalSmtp.name, data.teamASmtp.name],
  ] as Array<[string, string, string, string]>) {
    const options = await pickerOptions(page, nodeId, label, expected);
    expect(options).toContain(expected);
    expect(options).toContain(extra);
    const expectedOwn =
      nodeId === "sql" ? [expected, extra, data.secondTeamASource.name] : [expected, extra];
    expect(ourNames(options, data.suffix)).toEqual(expectedOwn.sort());
  }

  // Team B editor only sees the Global connections in lists and Design pickers.
  await logOut(page);
  await signIn(page, data.editorB, EDITOR_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  const globalOnly: Array<[string, string, string]> = [
    ["/api/data-sources", data.globalSource.name, data.teamASource.name],
    ["/api/hosts", data.globalHost.name, data.teamAHost.name],
    ["/api/http-connections", data.globalHttp.name, data.teamAHttp.name],
    ["/api/smtp-connections", data.globalSmtp.name, data.teamASmtp.name],
  ];
  for (const [path, globalName, hiddenName] of globalOnly) {
    const { names } = await listNames(page, path);
    expect(names).toContain(globalName);
    expect(names).not.toContain(hiddenName);
    expect(ourNames(names, data.suffix)).toEqual([globalName]);
  }
  await page.goto(`/tasks/${taskForEditorB}/design`);
  for (const [nodeId, label, expected, hidden] of [
    ["sql", "Data source", data.globalSource.name, data.teamASource.name],
    ["ssh", "Host", data.globalHost.name, data.teamAHost.name],
    ["http", "HTTP connection", data.globalHttp.name, data.teamAHttp.name],
    ["email", "SMTP connection", data.globalSmtp.name, data.teamASmtp.name],
  ] as Array<[string, string, string, string]>) {
    const options = await pickerOptions(page, nodeId, label, expected);
    expect(options).toContain(expected);
    expect(options).not.toContain(hidden);
    expect(ourNames(options, data.suffix)).toEqual([expected]);
  }

  // Removing the Team A membership revokes Team A connections on the next
  // request with the same editor account.
  await logOut(page);
  await adminLogin(page);
  const removed = await page.request.delete(
    `/api/teams/${data.teamA.id}/members/${data.memberAId}`,
  );
  expect(removed.status(), await removed.text()).toBe(204);
  await logOut(page);

  await signIn(page, data.editorA, EDITOR_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  const afterRemoval = await listNames(page, "/api/data-sources");
  expect(afterRemoval.names).toContain(data.globalSource.name);
  expect(afterRemoval.names).not.toContain(data.teamASource.name);
  expect(ourNames(afterRemoval.names, data.suffix)).toEqual([data.globalSource.name]);
  await page.goto(`/tasks/${taskAfterRemoval}/design`);
  const sqlOptions = await pickerOptions(page, "sql", "Data source", data.globalSource.name);
  expect(sqlOptions).toContain(data.globalSource.name);
  expect(sqlOptions).not.toContain(data.teamASource.name);
  expect(ourNames(sqlOptions, data.suffix)).toEqual([data.globalSource.name]);

  expect(errors).toEqual([]);
});

test("connection team scope blocks editor bypass and bound team deletion", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const errors = watchErrors(page);
  await adminLogin(page);
  const data = await seedScopeFixtures(page);

  const globalDefinition = connectionNodesDefinition(
    data.globalSource.id,
    data.globalHost.id,
    data.globalHttp.id,
    data.globalSmtp.id,
  );
  await json(
    await page.request.put(`/api/dags/${data.taskId}/draft`, {
      data: { definition: globalDefinition },
    }),
  );

  // Team B editor cannot bind a node to Team A's connection by id or name.
  await logOut(page);
  await signIn(page, data.editorB, EDITOR_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  const foreignDefinition = connectionNodesDefinition(
    data.teamASource.id,
    data.globalHost.id,
    data.globalHttp.id,
    data.globalSmtp.id,
  );
  const rejected = await page.request.put(`/api/dags/${data.taskId}/draft`, {
    data: { definition: foreignDefinition },
  });
  expect(rejected.status()).toBe(403);
  const rejectedText = await rejected.text();
  expect(rejectedText).toContain("not available to your team");
  expect(rejectedText).not.toContain(data.teamASource.name);

  const rejectedPublish = await page.request.post(`/api/dags/${data.taskId}/versions`, {
    data: { definition: foreignDefinition },
  });
  expect(rejectedPublish.status()).toBe(403);

  const savedDraft = (await json(
    await page.request.get(`/api/dags/${data.taskId}/draft`),
  )) as { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } };
  const sqlNode = savedDraft.definition.nodes.find((node) => node.id === "sql");
  expect(sqlNode?.config.data_source).toBe(String(data.globalSource.id));

  // Admin publishes a draft that already references Team A's connection.
  await logOut(page);
  await adminLogin(page);
  const preboundDefinition = connectionNodesDefinition(
    data.teamASource.id,
    data.globalHost.id,
    data.globalHttp.id,
    data.globalSmtp.id,
  );
  await json(
    await page.request.put(`/api/dags/${data.taskId}/draft`, {
      data: { definition: preboundDefinition },
    }),
  );

  // Team B editor may edit another node while keeping the existing binding.
  await logOut(page);
  await signIn(page, data.editorB, EDITOR_PASSWORD);
  await expect(page).toHaveURL(/\/$/);
  const editedOtherNode = connectionNodesDefinition(
    data.teamASource.id,
    data.globalHost.id,
    data.globalHttp.id,
    data.globalSmtp.id,
  );
  editedOtherNode.nodes.find((node) => node.id === "shell")!.config.command = "echo new";
  const allowedSave = await page.request.put(`/api/dags/${data.taskId}/draft`, {
    data: { definition: editedOtherNode },
  });
  expect(allowedSave.status(), await allowedSave.text()).toBe(200);
  const allowedPublish = await page.request.post(`/api/dags/${data.taskId}/versions`, {
    data: { definition: editedOtherNode },
  });
  expect(allowedPublish.status(), await allowedPublish.text()).toBe(201);

  // Re-binding the pre-existing node to another Team A connection is refused.
  const reboundDefinition = connectionNodesDefinition(
    data.secondTeamASource.id,
    data.globalHost.id,
    data.globalHttp.id,
    data.globalSmtp.id,
  );
  const rebound = await page.request.put(`/api/dags/${data.taskId}/draft`, {
    data: { definition: reboundDefinition },
  });
  expect(rebound.status()).toBe(403);

  // A team that still scopes live connections cannot be deleted (409), and
  // its connections stay Team-scoped instead of silently turning Global.
  await logOut(page);
  await adminLogin(page);
  const refused = await page.request.delete(`/api/teams/${data.teamA.id}`);
  expect(refused.status()).toBe(409);
  const refusedBody = (await refused.json()) as {
    detail: { message: string; connections: Array<{ kind: string; id: number; name: string }> };
  };
  const blockedNames = refusedBody.detail.connections.map((row) => row.name);
  expect(blockedNames).toEqual(
    expect.arrayContaining([
      data.teamASource.name,
      data.secondTeamASource.name,
      data.teamAHost.name,
      data.teamAHttp.name,
      data.teamASmtp.name,
    ]),
  );
  expect(refusedBody.detail.message).toContain(data.teamASource.name);

  const teams = (await json(await page.request.get("/api/teams"))) as Array<{
    id: number;
    name: string;
  }>;
  expect(teams.some((team) => team.id === data.teamA.id)).toBeTruthy();
  const sources = (await json(await page.request.get("/api/data-sources"))) as Array<{
    id: number;
    team_id: number | null;
    team_name: string | null;
  }>;
  const stillScoped = sources.find((row) => row.id === data.teamASource.id);
  expect(stillScoped?.team_id).toBe(data.teamA.id);
  expect(stillScoped?.team_name).toBe(data.teamA.name);

  expect(errors).toEqual([]);
});
