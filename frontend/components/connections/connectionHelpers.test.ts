import { describe, expect, it } from "vitest";

import {
  buildUnifiedConnections,
  draftTestPath,
  explain,
  matchesConnectionFilter,
  matchesUnifiedConnection,
  parseHosts,
  parseHttpConnections,
  parseSources,
  parseSmtpConnections,
  readTeamOptions,
  scopeLabel,
  teamScopeHint,
} from "@/components/connections/connectionHelpers";
import {
  connectionTypesFromSearch,
  connectionTypesUrl,
} from "@/components/connections/connectionTypes";

describe("connection team scope", () => {
  it("parses team_id and team_name on all four connection kinds", () => {
    const [source] = parseSources([
      { id: 1, name: "db", team_id: 7, team_name: "Team A", has_password: false },
    ])!;
    expect(source).toMatchObject({ team_id: 7, team_name: "Team A" });

    const [host] = parseHosts([
      { id: 2, name: "host", hostname: "10.0.0.5", port: 22, team_id: 7, team_name: "Team A" },
    ])!;
    expect(host).toMatchObject({ team_id: 7, team_name: "Team A" });

    const [http] = parseHttpConnections([
      {
        id: 3,
        name: "http",
        base_url: "https://example.test",
        has_password: false,
        team_id: 7,
        team_name: "Team A",
      },
    ])!;
    expect(http).toMatchObject({ team_id: 7, team_name: "Team A" });

    const [smtp] = parseSmtpConnections([
      {
        id: 4,
        name: "smtp",
        host: "smtp.example.test",
        port: 587,
        security: "starttls",
        has_password: false,
        from_address: "ops@example.test",
        team_id: 7,
        team_name: "Team A",
      },
    ])!;
    expect(smtp).toMatchObject({ team_id: 7, team_name: "Team A" });
  });

  it("defaults missing or global team scope to null", () => {
    for (const row of [
      ...parseSources([{ id: 1, name: "db" }])!,
      ...parseHosts([{ id: 2, name: "host", hostname: "10.0.0.5", port: 22 }])!,
      ...parseHttpConnections([
        { id: 3, name: "http", base_url: "https://example.test", has_password: false },
      ])!,
      ...parseSmtpConnections([
        {
          id: 4,
          name: "smtp",
          host: "smtp.example.test",
          port: 587,
          security: "starttls",
          has_password: false,
          from_address: "ops@example.test",
        },
      ])!,
    ]) {
      expect(row.team_id).toBeNull();
      expect(row.team_name).toBeNull();
      expect(scopeLabel(row)).toBe("Global");
    }
  });

  it("labels team scopes and falls back when the team name is missing", () => {
    expect(scopeLabel({ team_id: 3, team_name: "Payments" })).toBe("Payments");
    expect(scopeLabel({ team_id: 3, team_name: null })).toBe("Team #3");
  });

  it("keeps the team hint accurate when teams fail to load", () => {
    expect(teamScopeHint(7, "Service unavailable")).toBe(
      "Teams could not be loaded (Service unavailable). You can keep the current team or switch to Global.",
    );
    expect(teamScopeHint(null, "Service unavailable")).toBe(
      "Teams could not be loaded (Service unavailable). Only Global is available.",
    );
    expect(teamScopeHint(7, null)).toBe(
      "Global connections are visible to every editor. A team-scoped connection is visible only to members of that team.",
    );
  });

  it("reads team select options from the GET /teams payload", () => {
    expect(
      readTeamOptions([
        { id: 1, name: "Team A", members: [] },
        { id: "bad", name: "Ignored" },
        { id: 2, name: "" },
        null,
        { id: 3, name: "Team B" },
      ]),
    ).toEqual([
      { id: 1, name: "Team A" },
      { id: 3, name: "Team B" },
    ]);
    expect(readTeamOptions({ detail: "forbidden" })).toEqual([]);
  });

  it("surfaces the structured team delete guard message", () => {
    expect(
      explain(
        {
          detail: {
            message: "team is still scoped to connections: Team A DB",
            connections: [{ kind: "data_source", id: 1, name: "Team A DB" }],
          },
        },
        409,
      ),
    ).toBe("team is still scoped to connections: Team A DB");
  });

  it("maps draft test paths for all four connection kinds", () => {
    expect(draftTestPath("source")).toBe("/data-sources/test");
    expect(draftTestPath("host")).toBe("/hosts/test");
    expect(draftTestPath("http")).toBe("/http-connections/test");
    expect(draftTestPath("smtp")).toBe("/smtp-connections/test");
  });

  it("explains an active failure alert delete guard instead of calling it a task reference", () => {
    expect(
      explain(
        {
          detail: {
            message: "connection is used by active failure alerts on 1 task",
            reference_count: 1,
            tasks: [{ id: 9, name: "Nightly ETL" }],
          },
        },
        409,
      ),
    ).toBe(
      "Still used by active failure alerts on 1 task: Nightly ETL (9). Disable or change those alerts before deleting it.",
    );
  });

  it("unifies, filters, and searches all four connection types", () => {
    const sources = parseSources([
      {
        id: 1,
        name: "Analytics PG",
        jdbc_url: "jdbc:postgresql://db:5432/analytics",
        driver: "postgresql",
        username: "reader",
        has_password: true,
      },
      {
        id: 2,
        name: "Billing Oracle",
        jdbc_url: "jdbc:oracle:thin:@//ora:1521/PROD",
        driver: null,
        has_password: false,
      },
    ])!;
    const hosts = parseHosts([
      { id: 3, name: "Jump Host", hostname: "10.0.0.5", port: 22, team_id: 7, team_name: "Ops" },
    ])!;
    const http = parseHttpConnections([
      { id: 4, name: "Webhook API", base_url: "https://hooks.example.test", has_password: false },
    ])!;
    const smtp = parseSmtpConnections([
      {
        id: 5,
        name: "Alerts Mail",
        host: "smtp.example.test",
        port: 587,
        security: "starttls",
        has_password: false,
        from_address: "alerts@example.test",
      },
    ])!;

    const unified = buildUnifiedConnections(sources, hosts, http, smtp);
    expect(unified.map((row) => [row.name, row.badgeLabel, row.target])).toEqual([
      ["Alerts Mail", "SMTP", "smtp.example.test:587"],
      ["Analytics PG", "PostgreSQL", "jdbc:postgresql://db:5432/analytics"],
      ["Billing Oracle", "Oracle", "jdbc:oracle:thin:@//ora:1521/PROD"],
      ["Jump Host", "SSH", "10.0.0.5:22"],
      ["Webhook API", "HTTP", "https://hooks.example.test"],
    ]);

    expect(unified.filter((row) => matchesConnectionFilter(row, "all"))).toHaveLength(5);
    expect(unified.filter((row) => matchesConnectionFilter(row, "sources"))).toHaveLength(2);
    expect(unified.filter((row) => matchesConnectionFilter(row, "hosts"))).toHaveLength(1);
    expect(unified.filter((row) => matchesConnectionFilter(row, "http"))).toHaveLength(1);
    expect(unified.filter((row) => matchesConnectionFilter(row, "smtp"))).toHaveLength(1);

    expect(unified.filter((row) => matchesUnifiedConnection(row, "oracle")).map((r) => r.name)).toEqual([
      "Billing Oracle",
    ]);
    expect(unified.filter((row) => matchesUnifiedConnection(row, "ops")).map((r) => r.name)).toEqual([
      "Jump Host",
    ]);
    expect(
      unified.filter((row) => matchesUnifiedConnection(row, "alerts@example.test")).map((r) => r.name),
    ).toEqual(["Alerts Mail"]);
  });
});

describe("connection type URL state", () => {
  it("reads repeated and comma-separated type queries in order without duplicates", () => {
    expect(connectionTypesFromSearch("?type=sources&type=http")).toEqual(["sources", "http"]);
    expect(connectionTypesFromSearch("?type=smtp,http&type=smtp")).toEqual(["smtp", "http"]);
    expect(connectionTypesFromSearch("?type=bogus&type=http")).toEqual(["http"]);
    expect(connectionTypesFromSearch("?type=bogus")).toEqual([]);
    expect(connectionTypesFromSearch("")).toEqual([]);
  });

  it("maps legacy tab bookmarks and aliases to the Type filter", () => {
    expect(connectionTypesFromSearch("?tab=smtp")).toEqual(["smtp"]);
    expect(connectionTypesFromSearch("?tab=http")).toEqual(["http"]);
    expect(connectionTypesFromSearch("?tab=data-sources")).toEqual(["sources"]);
    expect(connectionTypesFromSearch("?tab=all")).toEqual([]);
    expect(connectionTypesFromSearch("?tab=unknown")).toEqual([]);
    // An explicit type query wins over a stale legacy tab value.
    expect(connectionTypesFromSearch("?tab=smtp&type=http&type=sources")).toEqual([
      "http",
      "sources",
    ]);
  });

  it("writes repeated type params, drops tab, and clears to a bare path", () => {
    expect(connectionTypesUrl("http://localhost/connections?tab=smtp", ["smtp", "http"])).toBe(
      "/connections?type=smtp&type=http",
    );
    expect(connectionTypesUrl("http://localhost/connections?type=http#top", [])).toBe(
      "/connections#top",
    );
    expect(
      connectionTypesUrl("http://localhost/connections?foo=1&tab=all", ["sources", "sources"]),
    ).toBe("/connections?foo=1&type=sources");
    expect(connectionTypesUrl("http://localhost/connections", ["bogus"])).toBe(
      "/connections",
    );
  });
});
