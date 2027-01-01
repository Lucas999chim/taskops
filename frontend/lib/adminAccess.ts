export type PermissionGroupKey = "tasks" | "runs";

export type PermissionDefinition = readonly [key: string, label: string, description?: string];

export type PermissionGroup = {
  key: PermissionGroupKey;
  label: string;
  permissions: readonly PermissionDefinition[];
};

export const PERMISSION_GROUPS: readonly PermissionGroup[] = [
  {
    key: "tasks",
    label: "Tasks",
    permissions: [
      ["task.view", "View tasks & runs"],
      ["task.trigger", "Run task"],
      ["task.select_version", "Choose run version"],
      ["task.edit", "Edit design & settings"],
      ["task.publish", "Publish & manage versions"],
      ["task.delete", "Delete task"],
      ["task.manage_access", "Manage task access"],
    ],
  },
  {
    key: "runs",
    label: "Runs",
    permissions: [
      ["task.view_dag", "View run DAG"],
      [
        "task.view_node_runs",
        "View node runs",
        "Access the Node Runs list and per-node execution history.",
      ],
      ["task.view_logs", "View technical logs"],
      ["task.view_xcom", "View XCom outputs"],
      ["task.download_artifacts", "Download artifacts"],
      ["task.cancel", "Cancel runs"],
      ["task.clear", "Clear & rerun nodes"],
      ["task.mark_success", "Mark runs / nodes success"],
    ],
  },
];

export function permissionGroup(key: PermissionGroupKey): PermissionGroup {
  return PERMISSION_GROUPS.find((group) => group.key === key) ?? PERMISSION_GROUPS[0];
}

export function taskAccessBadge(count: number): string {
  if (count <= 0) return "No tasks";
  return `${count} task${count === 1 ? "" : "s"}`;
}
