import { describe, expect, it } from "vitest";

import { canChangePassword } from "@/lib/session";

describe("canChangePassword", () => {
  it("allows local admins and local users", () => {
    expect(canChangePassword({ auth_source: "local" })).toBe(true);
    expect(canChangePassword({ auth_source: "local_user" })).toBe(true);
  });

  it("hides the entry for LDAP, service accounts and unknown states", () => {
    expect(canChangePassword({ auth_source: "ldap" })).toBe(false);
    expect(canChangePassword({ auth_source: "service" })).toBe(false);
    expect(canChangePassword({ auth_source: "service_account" })).toBe(false);
    expect(canChangePassword(null)).toBe(false);
  });
});
