import { describe, expect, it } from "vitest";

import {
  PERMISSION_GROUPS,
  permissionGroup,
  taskAccessBadge,
} from "@/lib/adminAccess";

describe("admin access permission catalog", () => {
  it("splits the 14 atomic permissions into Tasks (7) and Runs (7)", () => {
    expect(PERMISSION_GROUPS.map((group) => [group.label, group.permissions.length])).toEqual([
      ["Tasks", 7],
      ["Runs", 7],
    ]);
    const keys = PERMISSION_GROUPS.flatMap((group) =>
      group.permissions.map(([key]) => key),
    );
    expect(new Set(keys).size).toBe(14);
    expect(permissionGroup("tasks").permissions.map(([, label]) => label)).toEqual([
      "View tasks & runs",
      "Run task",
      "Choose run version",
      "Edit design & settings",
      "Publish & manage versions",
      "Delete task",
      "Manage task access",
    ]);
    expect(permissionGroup("runs").permissions.map(([, label]) => label)).toEqual([
      "View run DAG",
      "View technical logs",
      "View XCom outputs",
      "Download artifacts",
      "Cancel runs",
      "Clear & rerun nodes",
      "Mark runs / nodes success",
    ]);
  });

  it("formats compact task access count badges", () => {
    expect(taskAccessBadge(0)).toBe("No tasks");
    expect(taskAccessBadge(1)).toBe("1 task");
    expect(taskAccessBadge(3)).toBe("3 tasks");
  });
});
