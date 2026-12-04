export type RoleName = "viewer" | "operator" | "developer" | "admin";

export type SessionUser = {
  username: string;
  role: RoleName;
  auth_source: string;
};

export function canConfigure(role: RoleName) {
  return role === "developer" || role === "admin";
}

export function canTrigger(role: RoleName) {
  return role === "operator" || role === "developer" || role === "admin";
}

export function canMutateRun(role: RoleName, username: string, triggeredBy: string | null) {
  if (role === "admin") return true;
  return canTrigger(role) && triggeredBy === username;
}
