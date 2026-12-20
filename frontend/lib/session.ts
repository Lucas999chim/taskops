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
  | "task.trigger"
  | "task.cancel"
  | "task.clear"
  | "task.edit"
  | "task.publish"
  | "task.delete"
  | "task.manage_access";

export type SchedulerPausedStatus = {
  paused: boolean;
  reason?: string;
  paused_at?: string | null;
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
