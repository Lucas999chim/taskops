export type RoleName = "viewer" | "operator" | "developer" | "admin";

export type SessionUser = {
  username: string;
  role: RoleName;
  auth_source: string;
};

const COOKIE = "session";

export function readToken(): string | null {
  if (typeof document === "undefined") return null;
  const row = document.cookie.split("; ").find((part) => part.startsWith(`${COOKIE}=`));
  if (!row) return null;
  const value = row.slice(COOKIE.length + 1);
  return value ? decodeURIComponent(value) : null;
}

export function saveSession(token: string) {
  document.cookie = `${COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax`;
}

export function clearSession() {
  document.cookie = `${COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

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
