import { describe, expect, it } from "vitest";

import {
  canDropOnExplorerGroup,
  canManageConnections,
  connectionEmptyHint,
  connectionFailedHint,
  designFolderHint,
  designFolderOptions,
  taskMoveFolderTargets,
} from "@/lib/editorAccess";

const folders = [
  { id: 1, name: "Writable", can_create_task: true },
  { id: 2, name: "Read only", can_create_task: false },
  { id: 3, name: "Unflagged" },
];

describe("canManageConnections", () => {
  it("allows only admins, global admins, and legacy developers", () => {
    expect(canManageConnections(null)).toBe(false);
    expect(canManageConnections({ role: "user" })).toBe(false);
    expect(canManageConnections({ role: "viewer" })).toBe(false);
    expect(canManageConnections({ role: "user", is_global_admin: true })).toBe(true);
    expect(canManageConnections({ role: "developer" })).toBe(true);
    expect(canManageConnections({ role: "admin" })).toBe(true);
  });
});

describe("connection hints", () => {
  it("mentions the Connections page only for connection managers", () => {
    expect(connectionEmptyHint(true)).toBe(
      "No connections yet. Add one on the Connections page.",
    );
    expect(connectionEmptyHint(false)).toBe(
      "No connections available yet. Ask an admin to add one.",
    );
    expect(connectionFailedHint(true)).toContain("Connections page");
    expect(connectionFailedHint(false)).not.toContain("Connections page");
  });
});

describe("designFolderOptions", () => {
  it("keeps admins able to choose every folder and No folder", () => {
    const result = designFolderOptions(folders, 2, true);
    expect(result.options).toEqual([
      { value: "", label: "No folder" },
      { value: "1", label: "Writable" },
      { value: "2", label: "Read only" },
      { value: "3", label: "Unflagged" },
    ]);
    expect(result.currentReadOnly).toBe(false);
  });

  it("lists only writable folders for non-admins and never offers No folder", () => {
    const result = designFolderOptions(folders, 1, false);
    expect(result.options).toEqual([{ value: "1", label: "Writable" }]);
    expect(result.currentReadOnly).toBe(false);
  });

  it("keeps a read-only current folder as a labelled selected option", () => {
    const result = designFolderOptions(folders, 2, false);
    expect(result.options).toEqual([
      { value: "2", label: "Read only (read-only)" },
      { value: "1", label: "Writable" },
    ]);
    expect(result.currentReadOnly).toBe(true);
  });

  it("labels a folder missing from the visible list as read-only", () => {
    const result = designFolderOptions(folders, 99, false);
    expect(result.options[0]).toEqual({
      value: "99",
      label: "Folder #99 (read-only)",
    });
    expect(result.currentReadOnly).toBe(true);
  });
});

describe("designFolderHint", () => {
  it("shows the default hint for a writable current folder", () => {
    const selection = designFolderOptions(folders, 1, false);
    expect(designFolderHint(selection)).toBe("Moves the task between explorer folders.");
  });

  it("asks for a writable target when the read-only task can move somewhere", () => {
    const selection = designFolderOptions(folders, 2, false);
    expect(designFolderHint(selection)).toBe(
      "This task is in a folder you cannot edit. Choose a writable folder to move it.",
    );
  });

  it("explains when a read-only task has no writable folder to move to", () => {
    const selection = designFolderOptions(
      [{ id: 2, name: "Read only", can_create_task: false }],
      2,
      false,
    );
    expect(selection).toEqual({
      options: [{ value: "2", label: "Read only (read-only)" }],
      currentReadOnly: true,
    });
    expect(designFolderHint(selection)).toBe(
      "This task is in a read-only folder and you have no writable folders to move it to.",
    );
  });
});

describe("taskMoveFolderTargets", () => {
  it("returns every folder for admins", () => {
    expect(taskMoveFolderTargets(folders, 1, true).map((folder) => folder.id)).toEqual([
      1, 2, 3,
    ]);
  });

  it("keeps writable folders other than the current folder for non-admins", () => {
    expect(taskMoveFolderTargets(folders, 1, false)).toEqual([]);
    expect(
      taskMoveFolderTargets(
        [
          ...folders,
          { id: 4, name: "Second writable", can_create_task: true },
        ],
        1,
        false,
      ).map((folder) => folder.id),
    ).toEqual([4]);
  });
});

describe("canDropOnExplorerGroup", () => {
  it("lets admins drop anywhere, including unassigned", () => {
    expect(canDropOnExplorerGroup({ id: null, canCreateTask: false }, true)).toBe(true);
    expect(canDropOnExplorerGroup({ id: 2, canCreateTask: false }, true)).toBe(true);
  });

  it("blocks non-admins from unassigned and non-writable folders", () => {
    expect(canDropOnExplorerGroup({ id: null, canCreateTask: false }, false)).toBe(false);
    expect(canDropOnExplorerGroup({ id: 2, canCreateTask: false }, false)).toBe(false);
    expect(canDropOnExplorerGroup({ id: 1, canCreateTask: true }, false)).toBe(true);
  });

  it("excludes the task's current folder for non-admins", () => {
    expect(canDropOnExplorerGroup({ id: 1, canCreateTask: true }, false, 1)).toBe(false);
    expect(canDropOnExplorerGroup({ id: 3, canCreateTask: true }, false, 1)).toBe(true);
    expect(canDropOnExplorerGroup({ id: null, canCreateTask: false }, false, null)).toBe(false);
  });

  it("keeps admins able to drag over the task's current folder", () => {
    expect(canDropOnExplorerGroup({ id: 1, canCreateTask: true }, true, 1)).toBe(true);
  });

  it("keeps the legacy behaviour when currentFolderId is omitted", () => {
    expect(canDropOnExplorerGroup({ id: 1, canCreateTask: true }, false)).toBe(true);
  });
});
