import { describe, expect, it } from "vitest";

import {
  DEFAULT_WORKSPACE_NAME,
  DEFAULT_WORKSPACE_TAGLINE,
  cleanWorkspaceText,
  resolveWorkspaceName,
  resolveWorkspaceTagline,
} from "@/lib/appearance";
import { withWorkspaceName } from "@/lib/envBadge";

describe("appearance helpers", () => {
  it("sanitizes control characters and collapses whitespace", () => {
    expect(cleanWorkspaceText("  Acme\n\tOps\u0000  ", 40)).toBe("Acme Ops");
    expect(resolveWorkspaceName("   ")).toBe(DEFAULT_WORKSPACE_NAME);
    expect(resolveWorkspaceTagline(undefined)).toBe(DEFAULT_WORKSPACE_TAGLINE);
    expect(resolveWorkspaceTagline("   ")).toBe("");
    expect(resolveWorkspaceName("X".repeat(60))).toHaveLength(40);
    expect(resolveWorkspaceTagline("Y".repeat(120))).toHaveLength(80);
  });

  it("replaces the workspace name suffix in document titles", () => {
    expect(withWorkspaceName("Dashboard · TaskOps", "Acme Ops")).toBe(
      "Dashboard · Acme Ops",
    );
    expect(withWorkspaceName("TaskOps", "Acme Ops")).toBe("Acme Ops");
    expect(
      withWorkspaceName("Admin · Acme Ops", "TaskOps", ["TaskOps", "Acme Ops"]),
    ).toBe("Admin · TaskOps");
  });
});
