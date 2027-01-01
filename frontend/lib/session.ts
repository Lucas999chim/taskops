export type RoleName = "viewer" | "operator" | "developer" | "admin" | "user";

// While the session is being ended, console components must not fire one more
// authenticated request: the cookie is already gone, so it could only 401.
let sessionEnding = false;

export function beginSessionEnd() {
  sessionEnding = true;
}

export function endSessionEnd() {
  sessionEnding = false;
}

export function isSessionEnding() {
  return sessionEnding;
}

export type TaskPermission =
  | "task.view"
  | "task.view_dag"
  | "task.view_node_runs"
  | "task.download_artifacts"
  | "task.view_xcom"
  | "task.view_logs"
  | "task.trigger"
  | "task.select_version"
  | "task.cancel"
  | "task.clear"
  | "task.mark_success"
  | "task.edit"
  | "task.publish"
  | "task.delete"
  | "task.manage_access";

export type SchedulerPausedStatus = {
  paused: boolean;
  reason?: string;
  paused_at?: string | null;
  block_manual_triggers?: boolean;
};

export type SessionUser = {
  username: string;
  role: RoleName;
  auth_source: string;
  is_global_admin?: boolean;
  team_admin_of?: number[];
  global_permissions?: TaskPermission[];
  can_clear_any?: boolean;
  can_read_connections?: boolean;
  can_read_variables?: boolean;
  scheduler_paused?: SchedulerPausedStatus;
};

export function canConfigure(role: RoleName) {
  return role === "developer" || role === "admin";
}

/**
 * Only local password accounts (the built-in admin and local users) can change
 * their own password. LDAP identities change it in the identity provider.
 */
export function canChangePassword(me: Pick<SessionUser, "auth_source"> | null) {
  return me?.auth_source === "local" || me?.auth_source === "local_user";
}

export function canTrigger(role: RoleName) {
  return role === "operator" || role === "developer" || role === "admin";
}

export function canMutateRun(role: RoleName, username: string, triggeredBy: string | null) {
  if (role === "admin") return true;
  return canTrigger(role) && triggeredBy === username;
}

export function hasTaskPermission(
  permissions: string[] | undefined,
  permission: TaskPermission,
) {
  return Boolean(permissions?.includes(permission));
}

export function isGlobalAdmin(me: SessionUser | null) {
  return Boolean(me?.is_global_admin) || me?.role === "admin";
}

export function managesAnyTeam(me: SessionUser | null) {
  return Boolean(me?.team_admin_of && me.team_admin_of.length > 0);
}

/** Global admins and legacy developers manage Variables in every scope. */
export function canManageAllVariables(me: SessionUser | null) {
  return isGlobalAdmin(me) || canConfigure(me?.role ?? "viewer");
}

/** Team admins manage their own teams' Variables; task editors only read. */
export function canReadVariables(me: SessionUser | null) {
  if (!me) return false;
  if (me.can_read_variables !== undefined) return Boolean(me.can_read_variables);
  return (
    canManageAllVariables(me) ||
    managesAnyTeam(me) ||
    Boolean(me.can_read_connections)
  );
}

export function canWriteVariable(
  me: SessionUser | null,
  variable: { team_id: number | null },
) {
  if (!me) return false;
  if (canManageAllVariables(me)) return true;
  if (variable.team_id === null) return false;
  return Boolean(me.team_admin_of?.includes(variable.team_id));
}
