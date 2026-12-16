import { describe, expect, it } from "vitest";

import { tabFromSearch } from "@/lib/useTabQuery";

const KEYS = ["users", "teams", "roles"] as const;

describe("tabFromSearch", () => {
  it("returns a valid tab from the query string", () => {
    expect(tabFromSearch("?tab=teams", KEYS, "users")).toBe("teams");
    expect(tabFromSearch("?foo=1&tab=roles", KEYS, "users")).toBe("roles");
  });

  it("falls back for missing or unknown tabs", () => {
    expect(tabFromSearch("", KEYS, "users")).toBe("users");
    expect(tabFromSearch("?tab=unknown", KEYS, "users")).toBe("users");
    expect(tabFromSearch("?tab=", KEYS, "users")).toBe("users");
  });
});
