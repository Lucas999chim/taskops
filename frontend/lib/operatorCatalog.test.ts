import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectionLists } from "@/lib/connectionCatalog";
import {
  connectionRowsForKind,
  fallbackOperatorEntries,
  filterOperatorEntries,
  groupOperators,
  initialConfigFromParams,
  knownOperatorIds,
  mergeOperatorEntries,
  operatorFilterOptions,
  readOperatorCatalog,
  requestOperatorCatalog,
  resetOperatorCatalogCache,
  type OperatorCatalogEntry,
  type OperatorParam,
} from "@/lib/operatorCatalog";
import { OPERATORS } from "@/lib/dagDefinition";

afterEach(() => {
  resetOperatorCatalogCache();
  vi.unstubAllGlobals();
});

const CUSTOM: OperatorCatalogEntry = {
  id: "example_echo",
  label: "Example Echo",
  category: "Examples",
  description: "Echoes parameters.",
  icon: "Sparkles",
  kind: "standard",
  builtin: false,
  params: [
    {
      name: "message",
      label: "Message",
      type: "string",
      required: true,
      default: "hello",
      options: [],
      connectionKind: null,
      templateable: true,
      description: "",
    },
  ],
};

function param(overrides: Partial<OperatorParam>): OperatorParam {
  return {
    name: "value",
    label: "Value",
    type: "string",
    required: false,
    default: null,
    options: [],
    connectionKind: null,
    templateable: false,
    description: "",
    ...overrides,
  };
}

const CONNECTIONS: ConnectionLists = {
  canManageConnections: false,
  hosts: [{ id: "3", name: "ops-host" }],
  hostsFailed: false,
  hostsLoading: false,
  sources: [{ id: "7", name: "warehouse" }],
  sourcesFailed: true,
  sourcesLoading: false,
  http: [{ id: "9", name: "api" }],
  httpFailed: false,
  httpLoading: false,
  smtp: [{ id: "11", name: "mailer" }],
  smtpFailed: false,
  smtpLoading: false,
};

describe("readOperatorCatalog", () => {
  it("parses the backend envelope and every parameter type", () => {
    const parsed = readOperatorCatalog({
      operators: [
        {
          id: "example_echo",
          label: "Example Echo",
          category: "Examples",
          description: "Echoes parameters.",
          icon: "Sparkles",
          kind: "standard",
          builtin: false,
          params: [
            { name: "message", label: "Message", type: "string", required: true, default: "hi" },
            { name: "notes", label: "Notes", type: "text", templateable: true },
            { name: "count", label: "Count", type: "number", default: 2 },
            { name: "verbose", label: "Verbose", type: "boolean", default: false },
            { name: "mode", label: "Mode", type: "select", options: ["fast", "safe"] },
            {
              name: "source",
              label: "Data source",
              type: "connection",
              connection_kind: "data_source",
            },
          ],
        },
      ],
      errors: [{ file: "broken.py", error: "bad manifest" }],
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.operators).toHaveLength(1);
    const entry = parsed?.operators[0];
    expect(entry).toMatchObject({
      id: "example_echo",
      label: "Example Echo",
      kind: "standard",
      icon: "Sparkles",
      builtin: false,
    });
    expect(entry?.params.map((item) => item.type)).toEqual([
      "string",
      "text",
      "number",
      "boolean",
      "select",
      "connection",
    ]);
    expect(entry?.params[4].options).toEqual(["fast", "safe"]);
    expect(entry?.params[5].connectionKind).toBe("data_source");
    expect(entry?.params[1].templateable).toBe(true);
    expect(parsed?.errors).toEqual([{ file: "broken.py", error: "bad manifest" }]);
  });

  it("accepts legacy `name` labels and rejects a broken envelope", () => {
    const parsed = readOperatorCatalog({
      operators: [{ id: "legacy_op", name: "Legacy Op", params: [] }],
    });
    expect(parsed?.operators[0].label).toBe("Legacy Op");
    expect(readOperatorCatalog({ operators: "nope" })).toBeNull();
    expect(readOperatorCatalog(null)).toBeNull();
  });

  it("keeps the sensor kind and labels built-in sensors", () => {
    const parsed = readOperatorCatalog({
      operators: [
        {
          id: "wait_file",
          label: "Wait File",
          kind: "sensor",
          builtin: false,
          params: [],
        },
      ],
    });
    expect(parsed?.operators[0].kind).toBe("sensor");
    const fallback = fallbackOperatorEntries();
    expect(fallback.find((entry) => entry.id === "http_sensor")?.kind).toBe("sensor");
    expect(fallback.find((entry) => entry.id === "http_sensor")?.icon).toBe("Rss");
    expect(fallback.find((entry) => entry.id === "http_sensor")?.category).toBe("Sensor");
    expect(fallback.find((entry) => entry.id === "python_sensor")?.kind).toBe("sensor");
    expect(fallback.find((entry) => entry.id === "sql_sensor")?.kind).toBe("sensor");
    expect(fallback.find((entry) => entry.id === "python_branch")?.kind).toBe("branch");
    const importer = fallback.find((entry) => entry.id === "file_import");
    expect(importer?.label).toBe("File Import");
    expect(importer?.category).toBe("Database");
    expect(importer?.icon).toBe("FileSpreadsheet");
    expect(importer?.kind).toBe("standard");
    const compressor = fallback.find((entry) => entry.id === "file_compress");
    expect(compressor?.label).toBe("File Compress");
    expect(compressor?.category).toBe("Files");
    expect(compressor?.icon).toBe("FileArchive");
    expect(compressor?.kind).toBe("standard");
  });

  it("skips entries with an invalid id or parameter", () => {
    const parsed = readOperatorCatalog({
      operators: [
        { id: "bad id with spaces" },
        { id: "good_op", params: [{ name: "1bad" }] },
      ],
    });
    expect(parsed?.operators.map((entry) => entry.id)).toEqual(["good_op"]);
    expect(parsed?.operators[0].params).toEqual([]);
  });
});

describe("mergeOperatorEntries", () => {
  it("keeps the backend entries and appends each built-in exactly once", () => {
    const merged = mergeOperatorEntries([CUSTOM]);
    expect(merged.map((entry) => entry.id)).toContain("example_echo");
    const ids = merged.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const operator of OPERATORS) expect(ids).toContain(operator);
  });

  it("does not duplicate a built-in that the catalog already returned", () => {
    const builtins = fallbackOperatorEntries();
    const merged = mergeOperatorEntries(builtins);
    expect(merged).toHaveLength(builtins.length);
  });

  it("keeps the backend label for a built-in the catalog returned", () => {
    const returned = fallbackOperatorEntries().map((entry) =>
      entry.id === "ssh" ? { ...entry, label: "Backend SSH" } : entry,
    );
    const merged = mergeOperatorEntries(returned);
    expect(merged.find((entry) => entry.id === "ssh")?.label).toBe("Backend SSH");
  });
});

describe("groupOperators", () => {
  it("groups by category in the preferred order without duplicates", () => {
    const groups = groupOperators([...fallbackOperatorEntries(), CUSTOM, CUSTOM]);
    const titles = groups.map((group) => group.title);
    expect(titles).toContain("Examples");
    expect(titles[0]).toBe("Code");
    const ids = groups.flatMap((group) => group.operators.map((entry) => entry.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("example_echo");
  });
});

describe("initialConfigFromParams", () => {
  it("copies only stated defaults, including false and zero", () => {
    expect(
      initialConfigFromParams([
        param({ name: "message", default: "hello" }),
        param({ name: "count", type: "number", default: 0 }),
        param({ name: "verbose", type: "boolean", default: false }),
        param({ name: "missing" }),
      ]),
    ).toEqual({ message: "hello", count: 0, verbose: false });
  });
});

describe("connectionRowsForKind", () => {
  it("maps each backend connection kind to its saved list", () => {
    expect(connectionRowsForKind(CONNECTIONS, "data_source")).toEqual({
      rows: CONNECTIONS.sources,
      failed: true,
      loading: false,
    });
    expect(connectionRowsForKind(CONNECTIONS, "host")?.rows).toEqual(CONNECTIONS.hosts);
    expect(connectionRowsForKind(CONNECTIONS, "http_connection")?.rows).toEqual(CONNECTIONS.http);
    expect(connectionRowsForKind(CONNECTIONS, "smtp_connection")?.rows).toEqual(CONNECTIONS.smtp);
    expect(connectionRowsForKind(CONNECTIONS, null)).toBeNull();
  });
});

describe("operatorFilterOptions", () => {
  it("lists the catalog plus start and keeps an unknown current value visible", () => {
    const options = operatorFilterOptions([...fallbackOperatorEntries(), CUSTOM], "gone_plugin");
    expect(options[0]).toEqual({ label: "All operators", value: "" });
    expect(options.map((option) => option.value)).toContain("start");
    expect(options.map((option) => option.value)).toContain("example_echo");
    expect(options).toContainEqual({ label: "gone_plugin (unavailable)", value: "gone_plugin" });
  });
});

describe("filterOperatorEntries", () => {
  it("matches label, id, category and description case-insensitively", () => {
    const entries = fallbackOperatorEntries();
    const sql = filterOperatorEntries(entries, "SQL").map((entry) => entry.id);
    expect(sql).toContain("sql_execute");
    expect(sql).toContain("sql_sensor");
    expect(sql).not.toContain("bash");
    const sensor = filterOperatorEntries(entries, "Sensor").map((entry) => entry.id);
    expect(sensor).toContain("http_sensor");
    expect(sensor).toContain("sftp_sensor");
    expect(sensor).toContain("python_sensor");
    expect(sensor).not.toContain("timedelta");
    expect(filterOperatorEntries(entries, "File Import").map((entry) => entry.id)).toContain(
      "file_import",
    );
    expect(filterOperatorEntries(entries, "File Compress").map((entry) => entry.id)).toContain(
      "file_compress",
    );
    const database = groupOperators(entries).find((group) => group.title === "Database");
    expect(database?.operators.map((entry) => entry.id)).toContain("file_import");
    expect(database?.operators.map((entry) => entry.id)).toContain("sql_export");
    const groups = groupOperators(entries);
    const files = groups.find((group) => group.title === "Files");
    expect(files?.operators.map((entry) => entry.id)).toEqual(["file_compress"]);
    expect(groups.map((group) => group.title).indexOf("Files")).toBe(
      groups.map((group) => group.title).indexOf("Database") + 1,
    );
    const custom = filterOperatorEntries([CUSTOM], "parameters");
    expect(custom.map((entry) => entry.id)).toEqual(["example_echo"]);
    expect(filterOperatorEntries(entries, "  ")).toHaveLength(entries.length);
    expect(filterOperatorEntries(entries, "no-such-operator-xyz")).toEqual([]);
  });
});

describe("knownOperatorIds", () => {
  it("always includes start and every catalog id", () => {
    const known = knownOperatorIds([CUSTOM]);
    expect(known.has("start")).toBe(true);
    expect(known.has("example_echo")).toBe(true);
    expect(known.has("removed_plugin")).toBe(false);
  });
});

describe("operator catalog cache", () => {
  const body = {
    operators: [{ id: "example_echo", label: "Example Echo", builtin: false }],
    errors: [],
  };

  it("serves the TTL cache until resetOperatorCatalogCache clears it", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    resetOperatorCatalogCache();

    const first = await requestOperatorCatalog();
    const second = await requestOperatorCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    resetOperatorCatalogCache();
    await requestOperatorCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never caches a failed read", async () => {
    const fetchMock = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    resetOperatorCatalogCache();

    const first = await requestOperatorCatalog();
    expect(first.failed).toBe(true);
    await requestOperatorCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
