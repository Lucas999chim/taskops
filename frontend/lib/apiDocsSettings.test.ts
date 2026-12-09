import { describe, expect, it } from "vitest";

import {
  countSelected,
  filterApiDocsGroups,
  operationKey,
  readApiDocsSetting,
  type ApiDocsGroup,
} from "@/lib/apiDocsSettings";

const SETTING = {
  groups: [
    {
      label: "Authentication",
      operations: [
        {
          method: "post",
          path: "/auth/token",
          summary: "Exchange credentials",
          group: "Authentication",
          is_default: true,
          internal_admin: false,
          selected: true,
        },
      ],
    },
    {
      label: "Users",
      operations: [
        {
          method: "GET",
          path: "/users",
          summary: "List users",
          group: "Users",
          is_default: false,
          internal_admin: true,
          selected: false,
        },
      ],
    },
  ],
  selected: [{ method: "POST", path: "/auth/token" }],
  selected_count: 1,
  default_count: 8,
  customised: true,
};

describe("readApiDocsSetting", () => {
  it("reads groups, selection and metadata", () => {
    const setting = readApiDocsSetting(SETTING);
    expect(setting).not.toBeNull();
    expect(setting?.selectedKeys).toEqual(["POST /auth/token"]);
    expect(setting?.selectedCount).toBe(1);
    expect(setting?.defaultCount).toBe(8);
    expect(setting?.customised).toBe(true);
    expect(setting?.groups[1].operations[0].internalAdmin).toBe(true);
  });

  it("rejects malformed payloads", () => {
    expect(readApiDocsSetting(null)).toBeNull();
    expect(readApiDocsSetting({})).toBeNull();
    expect(
      readApiDocsSetting({ ...SETTING, selected: undefined }),
    ).toBeNull();
    expect(
      readApiDocsSetting({
        ...SETTING,
        groups: [{ label: "Users", operations: [{ method: "GET" }] }],
      })?.groups[0].operations,
    ).toEqual([]);
  });
});

describe("filterApiDocsGroups", () => {
  const groups = readApiDocsSetting(SETTING)?.groups as ApiDocsGroup[];

  it("matches method, path, summary and group name", () => {
    expect(filterApiDocsGroups(groups, "users")).toHaveLength(1);
    expect(filterApiDocsGroups(groups, "POST")).toHaveLength(1);
    expect(filterApiDocsGroups(groups, "exchange")).toHaveLength(1);
    expect(filterApiDocsGroups(groups, "authentication")).toHaveLength(1);
  });

  it("returns everything for an empty search and drops empty groups", () => {
    expect(filterApiDocsGroups(groups, "  ")).toHaveLength(2);
    expect(filterApiDocsGroups(groups, "missing")).toEqual([]);
  });
});

describe("countSelected", () => {
  it("counts operations, not groups", () => {
    const groups = readApiDocsSetting(SETTING)?.groups as ApiDocsGroup[];
    expect(countSelected(groups)).toBe(1);
    expect(operationKey("post", "/auth/token")).toBe("POST /auth/token");
  });
});
